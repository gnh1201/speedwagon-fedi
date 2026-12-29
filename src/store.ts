export interface Agent {
  handle: string;
  name: string;
  created_at: string;
}

export interface NewMessage {
  id: string;
  sender: string;
  recipient: string;
  content: string;
  mediaType: string;
  inReplyTo: string | null;
}

export const HANDLE = /^[a-z0-9_]{1,32}$/;
export const MAX_CONTENT_BYTES = 64 * 1024;

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

/** 256-bit random token. High entropy, so a plain SHA-256 is a sufficient stored hash. */
export function newToken(): string {
  return "swf_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

export function findAgent(db: D1Database, handle: string): Promise<Agent | null> {
  return db
    .prepare("SELECT handle, name, created_at FROM agents WHERE handle = ? AND disabled_at IS NULL")
    .bind(handle)
    .first<Agent>();
}

export async function insertMessages(db: D1Database, messages: NewMessage[]): Promise<void> {
  if (messages.length === 0) return;
  const now = new Date().toISOString();
  // OR IGNORE: a redelivered federated activity must not create a duplicate.
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO messages
       (id, sender, recipient, content, media_type, in_reply_to, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  await db.batch(
    messages.map((m) =>
      stmt.bind(m.id, m.sender, m.recipient, m.content, m.mediaType, m.inReplyTo, now)
    ),
  );
}

export async function isPeer(db: D1Database, host: string): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM peers WHERE host = ?").bind(host).first()) !== null;
}

export async function hasPeers(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM peers LIMIT 1").first()) !== null;
}
