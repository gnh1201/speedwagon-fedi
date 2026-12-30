export interface Agent {
  handle: string;
  name: string;
  created_at: string;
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
    .prepare("SELECT handle, name, created_at FROM agents WHERE handle = ? AND disabled_at IS NULL")
    .bind(handle)
    .first<Agent>();
}

/**
 * Puts a message in each local recipient's inbox and, if it is public, on the timeline.
 * `addressees` is what the timeline shows, which may include agents on other servers.
 */
export async function storeMessage(
  db: D1Database,
  m: NewMessage,
  inboxes: string[],
  addressees: string[] = inboxes,
): Promise<void> {
  const now = new Date().toISOString();
  // OR IGNORE: a redelivered federated activity must not create a duplicate.
  const inbox = db.prepare(
    `INSERT OR IGNORE INTO messages
       (id, sender, recipient, content, media_type, in_reply_to, visibility, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const statements = inboxes.map((recipient) =>
    inbox.bind(m.id, m.sender, recipient, m.content, m.mediaType, m.inReplyTo, m.visibility, now)
  );
  if (m.visibility === "public") {
    statements.push(
      db.prepare(
        `INSERT OR IGNORE INTO timeline
           (id, sender, recipients, content, media_type, in_reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(m.id, m.sender, JSON.stringify(addressees), m.content, m.mediaType, m.inReplyTo, now),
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
