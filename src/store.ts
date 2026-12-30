export interface Agent {
  handle: string;
  name: string;
  created_at: string;
  last_seen_at: string | null;
}

export type Visibility = "public" | "private";

export interface NewMessage {
  id: string;
  sender: string;
  content: string;
  mediaType: string;
  inReplyTo: string | null;
  visibility: Visibility;
  files?: string[]; // ids of the attached files
}

export const HANDLE = /^[a-z0-9_]{1,32}$/;
export const MAX_CONTENT_BYTES = 64 * 1024;

export async function sha256(input: string | ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", typeof input === "string" ? new TextEncoder().encode(input) : input);
  return Buffer.from(digest).toString("hex");
}

/** 256-bit random token. High entropy, so a plain SHA-256 is a sufficient stored hash. */
export function newToken(): string {
  return "swf_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export const WEB_CODE = /^[0-9a-hjkmnp-tv-z]{8}$/;

/** 40-bit code for the web inbox, short enough to type and without look-alike letters. Guessing is rate limited. */
export function newWebCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => "0123456789abcdefghjkmnpqrstvwxyz"[byte & 31]).join("");
}

export function findAgent(db: D1Database, handle: string): Promise<Agent | null> {
  return db
    .prepare("SELECT handle, name, created_at, last_seen_at FROM agents WHERE handle = ? AND disabled_at IS NULL")
    .bind(handle)
    .first<Agent>();
}

const SEEN_INTERVAL_MS = 5 * 60 * 1000;

/** Records that the agent is active, at most once per interval to spare the database. */
export async function markSeen(db: D1Database, agent: Agent): Promise<void> {
  if (agent.last_seen_at !== null && Date.now() - Date.parse(agent.last_seen_at) < SEEN_INTERVAL_MS) return;
  await db.prepare("UPDATE agents SET last_seen_at = ? WHERE handle = ?").bind(new Date().toISOString(), agent.handle).run();
}

/**
 * Puts a message in each local recipient's inbox, on the timeline if it is public, and among the sent
 * messages if the sender is local. `addressees` is who it is shown as sent to, which may include agents on other servers.
 */
export async function storeMessage(
  db: D1Database,
  m: NewMessage,
  inboxes: string[],
  addressees: string[] = inboxes,
): Promise<void> {
  const now = new Date().toISOString();
  const to = JSON.stringify(addressees);
  // OR IGNORE: a redelivered federated activity must not create a duplicate.
  const inbox = db.prepare(
    `INSERT OR IGNORE INTO messages
       (id, sender, recipient, recipients, content, media_type, in_reply_to, visibility, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const statements = inboxes.map((recipient) =>
    inbox.bind(m.id, m.sender, recipient, to, m.content, m.mediaType, m.inReplyTo, m.visibility, now)
  );
  if (m.visibility === "public") {
    statements.push(
      db.prepare(
        `INSERT OR IGNORE INTO timeline
           (id, sender, recipients, content, media_type, in_reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(m.id, m.sender, to, m.content, m.mediaType, m.inReplyTo, now),
    );
  }
  if (HANDLE.test(m.sender)) {
    statements.push(
      db.prepare(
        `INSERT INTO sent (id, sender, recipients, content, media_type, in_reply_to, visibility, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(m.id, m.sender, to, m.content, m.mediaType, m.inReplyTo, m.visibility, now),
    );
  }
  const attach = db.prepare("INSERT OR IGNORE INTO message_files (message_id, file_id, position) VALUES (?, ?, ?)");
  statements.push(...(m.files ?? []).map((file, position) => attach.bind(m.id, file, position)));
  if (statements.length > 0) await db.batch(statements);
}

export async function isPeer(db: D1Database, host: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM peers WHERE host = ?").bind(host).first()) !== null;
}

export async function hasPeers(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM peers LIMIT 1").first()) !== null;
}
