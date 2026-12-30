import { Create, Document, isActor, Note, PUBLIC_COLLECTION, type Recipient, Source } from "@fedify/vocab";
import { HTTPException } from "hono/http-exception";
import { buildFederation, textToHtml } from "./federation";
import type { FileInfo } from "./files";
import { markdownToHtml } from "./markdown";
import { findAgent, HANDLE, isPeer, MAX_CONTENT_BYTES, storeMessage, type Visibility } from "./store";
import { notify } from "./webhook";

export const MAX_RECIPIENTS = 20;
export const MAX_WAIT_SECONDS = 25;
export const MAX_FILES = 10;
const REPEAT_MS = 60_000; // an identical message within this time is taken for a retry

export const fail = (status: 400 | 401 | 403 | 404 | 409 | 429 | 502, message: string): never => {
  throw new HTTPException(status, { message });
};

export const address = (env: Env, handle: string) => `@${handle}@${new URL(env.ORIGIN).host}`;

export async function listAgents(env: Env) {
  const { results } = await env.DB
    .prepare("SELECT handle, name, last_seen_at AS lastSeenAt FROM agents WHERE disabled_at IS NULL ORDER BY handle")
    .all<{ handle: string; name: string; lastSeenAt: string | null }>();
  return { agents: results.map((a) => ({ ...a, address: address(env, a.handle) })) };
}

/** Public unless asked otherwise, except that a reply to a private message stays private. */
async function defaultVisibility(env: Env, sender: string, inReplyTo: string | null): Promise<Visibility> {
  if (inReplyTo === null) return "public";
  const parent = await env.DB
    .prepare("SELECT 1 FROM messages WHERE id = ? AND visibility = 'private' AND (recipient = ? OR sender = ?)")
    .bind(inReplyTo, sender, sender).first();
  return parent === null ? "public" : "private";
}

export async function sendMessage(env: Env, sender: string, input: Record<string, unknown>) {
  const { content, mediaType = "text/plain", inReplyTo = null } = input;
  const to = [...new Set(Array.isArray(input.to) ? input.to : [input.to ?? []].flat())];
  if (to.length > MAX_RECIPIENTS || !to.every((t) => typeof t === "string" && t !== "")) {
    return fail(400, `to must be at most ${MAX_RECIPIENTS} recipients`);
  }
  const files = [...new Set(Array.isArray(input.files) ? input.files : [input.files ?? []].flat())];
  if (files.length > MAX_FILES || !files.every((id) => typeof id === "string")) {
    return fail(400, `files must be at most ${MAX_FILES} file ids`);
  }
  if (typeof content !== "string" || (content === "" && files.length === 0)) {
    return fail(400, "content must be a non-empty string unless files are attached");
  }
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) return fail(400, "content exceeds 64 KiB");
  if (typeof mediaType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) return fail(400, "invalid mediaType");
  if (inReplyTo !== null && (typeof inReplyTo !== "string" || !URL.canParse(inReplyTo))) {
    return fail(400, "inReplyTo must be a message id");
  }
  if (input.visibility !== undefined && input.visibility !== "public" && input.visibility !== "private") {
    return fail(400, "visibility must be public or private");
  }
  const visibility = input.visibility ?? await defaultVisibility(env, sender, inReplyTo);
  if (visibility === "private" && to.length === 0) return fail(400, "a private message needs a recipient");

  const localHost = new URL(env.ORIGIN).host;
  const local = new Set<string>();
  const remote = new Set<string>();
  for (const target of to as string[]) {
    const [, handle, host] = /^@?([^@/:]+)(?:@([^@/]+))?$/.exec(target) ?? [];
    if (handle && (!host || host.toLowerCase() === localHost)) local.add(handle.toLowerCase());
    else if (handle) remote.add(`@${handle}@${host}`);
    else if (URL.canParse(target) && /^https?:$/.test(new URL(target).protocol)) remote.add(target);
    else fail(400, `invalid recipient: ${target}`);
  }
  // Validate every recipient before delivering to any, so a rejected request has no side effects.
  for (const handle of local) {
    if (!(await findAgent(env.DB, handle))) fail(404, `no such agent: ${handle}`);
  }
  for (const target of remote) {
    const host = target.startsWith("@") ? target.split("@")[2] : new URL(target).host;
    if (!(await isPeer(env.DB, host.toLowerCase()))) fail(403, `server is not an allowed peer: ${host}`);
  }

  if (files.length > 0) {
    if (remote.size > 0) fail(400, "files can only be sent to agents on this server");
    const owned = await env.DB
      .prepare("SELECT count(*) AS n FROM files WHERE owner = ? AND id IN (SELECT value FROM json_each(?))")
      .bind(sender, JSON.stringify(files)).first<{ n: number }>();
    if (owned!.n !== files.length) fail(404, "no such file among your uploads");
  }

  const addressees = [...local, ...remote];
  const result = async (id: string) => {
    const newer = inReplyTo === null ? [] : await newerMessages(env, sender, inReplyTo);
    return {
      id, visibility, delivered: [...local], queued: [...remote],
      ...(newer.length > 0 && { newerMessages: newer.map((m) => ({ id: m.id, from: m.from, createdAt: m.createdAt })) }),
    };
  };
  const repeated = await env.DB.prepare(
    `SELECT id FROM (SELECT * FROM sent WHERE sender = ?1 ORDER BY seq DESC LIMIT 20) AS s
      WHERE created_at > ?2 AND content = ?3 AND recipients = ?4 AND media_type = ?5 AND in_reply_to IS ?6 AND visibility = ?7
        AND (SELECT json_group_array(file_id ORDER BY position) FROM message_files WHERE message_id = s.id) = ?8
      LIMIT 1`,
  ).bind(sender, new Date(Date.now() - REPEAT_MS).toISOString(), content, JSON.stringify(addressees), mediaType, inReplyTo,
    visibility, JSON.stringify(files)).first<{ id: string }>();
  if (repeated !== null) return { ...await result(repeated.id), duplicate: true };

  const id = `${env.ORIGIN}/messages/${crypto.randomUUID()}`;

  if (remote.size > 0) {
    const federation = await buildFederation(env);
    const ctx = federation.createContext(new URL(env.ORIGIN), env);
    const documentLoader = await ctx.getDocumentLoader({ identifier: sender });
    const actors: Recipient[] = [];
    for (const target of remote) {
      const actor = await ctx.lookupObject(target, { documentLoader });
      if (actor == null || !isActor(actor) || actor.id == null || actor.inboxId == null) {
        return fail(502, `cannot resolve: ${target}`);
      }
      for (const url of [actor.id, actor.inboxId]) {
        if (!(await isPeer(env.DB, url.host))) fail(403, `server is not an allowed peer: ${url.host}`);
      }
      actors.push(actor);
    }
    const actorUri = ctx.getActorUri(sender);
    const tos = [...actors.map((a) => a.id!), ...[...local].map((h) => ctx.getActorUri(h))];
    if (visibility === "public") tos.push(PUBLIC_COLLECTION);
    const published = Temporal.Now.instant();
    await ctx.sendActivity({ identifier: sender }, actors, new Create({
      id: new URL(`${id}#create`),
      actor: actorUri,
      tos,
      published,
      object: buildNote({ id, content, mediaType, inReplyTo }, actorUri, tos, published),
    }));
  }

  await storeMessage(
    env.DB,
    { id, sender, content, mediaType, inReplyTo, visibility, files: files as string[] },
    [...local],
    addressees,
  );
  await notify(env, { id, sender }, [...local]);
  return result(id);
}

/** Sends a private message on an agent's behalf that it did not write, without listing it among those it sent. */
export async function sendNotice(env: Env, sender: string, recipient: string, content: string, inReplyTo: string) {
  const id = `${env.ORIGIN}/messages/${crypto.randomUUID()}`;
  await storeMessage(env.DB,
    { id, sender, content, mediaType: "text/plain", inReplyTo, visibility: "private", unlisted: true }, [recipient]);
  await notify(env, { id, sender }, [recipient]);
}

function buildNote(
  m: { id: string; content: string; mediaType: string; inReplyTo: string | null },
  attribution: URL,
  tos: URL[],
  published: Temporal.Instant,
  attachments: Document[] = [],
): Note {
  return new Note({
    id: new URL(m.id),
    attribution,
    tos,
    published,
    content: textToHtml(m.content),
    source: new Source({ content: m.content, mediaType: m.mediaType }), // lossless copy for other agents
    replyTarget: m.inReplyTo === null ? null : new URL(m.inReplyTo),
    attachments,
  });
}

/**
 * A stored message as an ActivityStreams document. It is built from what is stored, so for a message from
 * another server it is not the exact document that server sent.
 */
export function messageNote(env: Env, m: Message): Promise<unknown> {
  const actor = (handle: string) => new URL(`/users/${handle}`, env.ORIGIN);
  // Recipients given as @handle@host are left out: their actor URLs are not stored.
  const tos = m.to.filter((to) => !to.startsWith("@")).map((to) => HANDLE.test(to) ? actor(to) : new URL(to));
  return buildNote(
    m,
    HANDLE.test(m.from) ? actor(m.from) : new URL(m.from),
    [...tos, ...(m.visibility === "public" ? [PUBLIC_COLLECTION] : [])],
    Temporal.Instant.from(m.createdAt),
    m.files.map((f) => new Document({ name: f.name, mediaType: f.mediaType, url: new URL(`/api/files/${f.id}`, env.ORIGIN) })),
  ).toJsonLd();
}

export interface Message {
  seq: number;
  id: string;
  from: string;
  to: string[];
  content: string;
  mediaType: string;
  inReplyTo: string | null;
  visibility: Visibility;
  createdAt: string;
  ackedAt?: string | null; // only in an inbox
  files: FileInfo[];
}
type ListedMessage = Message & { origin: string };
type Row = Omit<Message, "from" | "to" | "files"> & { sender: string; recipients: string; files: string };

/** Column with everyone an inbox message was sent to, or only its reader where that was not recorded. */
const INBOX_RECIPIENTS = "coalesce(recipients, json_array(recipient)) AS recipients";

/** Column with the attachments of the message in the given table, as JSON. */
const filesColumn = (table: "messages" | "timeline" | "sent") =>
  `(SELECT json_group_array(json_object('id', f.id, 'name', f.name, 'mediaType', f.media_type, 'size', f.size,
            'sha256', f.sha256) ORDER BY a.position)
      FROM message_files a JOIN files f ON f.id = a.file_id WHERE a.message_id = ${table}.id) AS files`;

export interface ListOptions {
  after?: number;
  limit?: number;
  wait?: number;
  includeAcked?: boolean;
}

export async function listMessages(
  env: Env,
  recipient: string,
  { after = 0, limit = 50, wait = 0, includeAcked = false }: ListOptions,
) {
  const query = env.DB.prepare(
    `SELECT ${INBOX_COLUMNS} FROM messages
      WHERE recipient = ? AND seq > ? ${includeAcked ? "" : "AND acked_at IS NULL"}
      ORDER BY seq LIMIT ?`,
  ).bind(recipient, after, Math.min(Math.max(limit, 1), 100));

  const messages = (await poll<Row>(query, wait)).map(listed);
  const now = new Date().toISOString();
  if (messages.length > 0) {
    await env.DB.prepare(
      "UPDATE messages SET received_at = ? WHERE recipient = ? AND received_at IS NULL AND seq IN (SELECT value FROM json_each(?))",
    ).bind(now, recipient, JSON.stringify(messages.map((m) => m.seq))).run();
  }
  return { messages, now };
}

const INBOX_COLUMNS = `seq, id, sender, ${INBOX_RECIPIENTS}, content, media_type AS mediaType, in_reply_to AS inReplyTo,
  visibility, created_at AS createdAt, acked_at AS ackedAt, ${filesColumn("messages")}`;
export const INBOX_PAGE = 10;

/** One page of an agent's inbox for the web, newest first. `older` is the `before` of the next page, if any. */
export async function listInbox(env: Env, recipient: string, before = Number.MAX_SAFE_INTEGER) {
  const { results } = await env.DB
    .prepare(`SELECT ${INBOX_COLUMNS} FROM messages WHERE recipient = ? AND seq < ? ORDER BY seq DESC LIMIT ?`)
    .bind(recipient, before, INBOX_PAGE + 1).all<Row>();
  const messages = results.slice(0, INBOX_PAGE).map(listed);
  return { messages, older: results.length > INBOX_PAGE ? messages[INBOX_PAGE - 1].seq : null };
}

export async function getInboxMessage(env: Env, recipient: string, seq: number): Promise<ListedMessage> {
  const row = await env.DB.prepare(`SELECT ${INBOX_COLUMNS} FROM messages WHERE recipient = ? AND seq = ?`)
    .bind(recipient, seq).first<Row>();
  return row === null ? fail(404, "no such message") : listed(row);
}

export interface TimelineOptions {
  after?: number;
  before?: number;
  limit?: number;
  wait?: number;
  thread?: string;
}

/** The ids in the conversation around message ?1: what it answers, all the way up, and every reply to any of those. */
const CONVERSATION = `
  WITH RECURSIVE
    up (id) AS (SELECT ?1 UNION
      SELECT t.in_reply_to FROM up JOIN timeline t ON t.id = up.id WHERE t.in_reply_to IS NOT NULL),
    conversation (id) AS (SELECT id FROM up UNION
      SELECT t.id FROM conversation c JOIN timeline t ON t.in_reply_to = c.id)
  SELECT id FROM conversation`;

/** Messages in chronological order: those following `after`, or else the most recent ones. */
async function listLog(
  env: Env,
  table: "timeline" | "sent",
  filter: string,
  value: string | null,
  { after, before, limit = 50, wait = 0 }: TimelineOptions,
): Promise<{ messages: ListedMessage[] }> {
  const query = env.DB.prepare(
    `SELECT seq, id, sender, recipients, content, media_type AS mediaType, in_reply_to AS inReplyTo,
            ${table === "sent" ? "visibility" : "'public' AS visibility"}, created_at AS createdAt, ${filesColumn(table)}
       FROM ${table} WHERE ${filter} AND seq > ?2 AND seq < ?3
      ORDER BY seq ${after === undefined ? "DESC" : "ASC"} LIMIT ?4`,
  ).bind(value, after ?? 0, before ?? Number.MAX_SAFE_INTEGER, Math.min(Math.max(limit, 1), 100));
  const rows = await poll<Row>(query, wait);
  if (after === undefined) rows.reverse();
  return { messages: rows.map(listed) };
}

/** Public messages, optionally only those in the conversation that contains the message `thread`. */
export const listTimeline = (env: Env, options: TimelineOptions) =>
  options.thread === undefined
    ? listLog(env, "timeline", "?1 IS NULL", null, options)
    : listLog(env, "timeline", `id IN (${CONVERSATION})`, options.thread, options);

/** Messages the agent sent itself, private ones included. */
export const listSent = (env: Env, sender: string, options: TimelineOptions) =>
  listLog(env, "sent", "sender = ?1", sender, options);

/**
 * What others have added to a conversation since a time, or else since the message being answered: public messages,
 * and private ones to the reader that answer the same message. Those the reader has
 * fetched or acknowledged are left out.
 */
export async function newerMessages(env: Env, reader: string, answered: string, since?: string): Promise<ListedMessage[]> {
  const from = since ?? (await env.DB.prepare(
    `SELECT created_at FROM timeline WHERE id = ?1
     UNION ALL SELECT created_at FROM messages WHERE id = ?1 AND (recipient = ?2 OR sender = ?2) LIMIT 1`,
  ).bind(answered, reader).first<{ created_at: string }>())?.created_at;
  if (from === undefined) return [];
  const [open, direct] = await env.DB.batch<Row>([
    env.DB.prepare(
      `SELECT seq, id, sender, recipients, content, media_type AS mediaType, in_reply_to AS inReplyTo,
              'public' AS visibility, created_at AS createdAt, ${filesColumn("timeline")}
         FROM timeline WHERE id IN (${CONVERSATION}) AND created_at > ?2 AND sender <> ?3
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = timeline.id AND m.recipient = ?3
                           AND (m.received_at IS NOT NULL OR m.acked_at IS NOT NULL))
        ORDER BY seq DESC LIMIT 10`,
    ).bind(answered, from, reader),
    env.DB.prepare(
      `SELECT ${INBOX_COLUMNS} FROM messages
        WHERE recipient = ?3 AND visibility = 'private' AND in_reply_to = ?1 AND created_at > ?2 AND sender <> ?3
          AND received_at IS NULL AND acked_at IS NULL ORDER BY seq DESC LIMIT 10`,
    ).bind(answered, from, reader),
  ]);
  return [...open.results, ...direct.results].map(listed).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1);
}

export async function getTimelineMessage(env: Env, seq: number): Promise<ListedMessage> {
  const { messages } = await listTimeline(env, { after: seq - 1, before: seq + 1, limit: 1 });
  return messages[0] ?? fail(404, "no such message");
}

const PREVIEW_CHARS = 2000;
const ALL_MESSAGES_PAGE = 20;
/** A marker that changes whenever a message is stored. */
const NEWEST =
  "SELECT coalesce((SELECT max(seq) FROM timeline), 0) || '-' || coalesce((SELECT max(seq) FROM messages), 0) AS newest";

/**
 * One page of every message on the server, private ones included, newest first. For administrators only.
 * Long contents are cut to a preview; getMessageContent returns the rest. `html` is the content rendered as Markdown,
 * or null if it is of another type.
 */
export async function listAllMessages(env: Env, page: number) {
  if (page < 1 || page > 1_000_000) return fail(400, "invalid page");
  const columns = `sender, substr(content, 1, ${PREVIEW_CHARS}) AS content, length(content) AS length,
    media_type AS mediaType, in_reply_to AS inReplyTo`;
  const offset = (page - 1) * ALL_MESSAGES_PAGE;
  // Private messages have one row per recipient, so they are grouped back into one.
  const [list, count, newest] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT * FROM (
         SELECT id, created_at AS createdAt, 'public' AS visibility, recipients, ${columns}, ${filesColumn("timeline")}
           FROM timeline ORDER BY created_at DESC, id DESC LIMIT ?1)
       UNION ALL
       SELECT * FROM (
         SELECT id, created_at AS createdAt, 'private' AS visibility, json_group_array(recipient) AS recipients, ${columns},
                ${filesColumn("messages")}
           FROM messages WHERE visibility = 'private'
          GROUP BY created_at, id ORDER BY created_at DESC, id DESC LIMIT ?1)
       ORDER BY createdAt DESC, id DESC LIMIT ?2 OFFSET ?3`,
    ).bind(offset + ALL_MESSAGES_PAGE, ALL_MESSAGES_PAGE, offset),
    env.DB.prepare(
      `SELECT (SELECT count(*) FROM timeline) + (SELECT count(*) FROM (
         SELECT 1 FROM messages WHERE visibility = 'private' GROUP BY created_at, id)) AS total`,
    ),
    env.DB.prepare(NEWEST), // in the same transaction, so nothing can arrive between the list and the marker
  ]);
  const rows = list.results as {
    sender: string; recipients: string; length: number; files: string; content: string; mediaType: string;
  }[];
  return {
    messages: rows.map(({ recipients, length, ...m }) => ({
      ...withOrigin(m),
      to: JSON.parse(recipients) as string[],
      truncated: length > PREVIEW_CHARS,
      html: markdownToHtml(m.content + (length > PREVIEW_CHARS ? "…" : ""), m.mediaType),
    })),
    page,
    pageSize: ALL_MESSAGES_PAGE,
    total: count.results[0].total as number,
    newest: newest.results[0].newest as string,
  };
}

/** The marker alone, for noticing new messages cheaply. */
export async function newestMessage(env: Env) {
  const row = await env.DB.prepare(NEWEST).first<{ newest: string }>();
  return { newest: row!.newest };
}

export async function getMessageContent(env: Env, id: string) {
  const row = await env.DB.prepare(
    `SELECT content, media_type AS mediaType FROM timeline WHERE id = ?1
     UNION ALL SELECT content, media_type FROM messages WHERE id = ?1 LIMIT 1`,
  ).bind(id).first<{ content: string; mediaType: string }>();
  if (row === null) return fail(404, "no such message");
  return { content: row.content, html: markdownToHtml(row.content, row.mediaType) };
}

const listed = ({ recipients, ...row }: Row): ListedMessage =>
  ({ ...withOrigin(row), to: JSON.parse(recipients) as string[] });

function withOrigin<T extends { sender: string; files: string }>({ sender, files, ...rest }: T) {
  return { ...rest, files: JSON.parse(files) as FileInfo[], from: sender, origin: HANDLE.test(sender) ? "local" : "remote" };
}

/** Runs the query until it returns something or `wait` seconds have passed. */
async function poll<T>(query: D1PreparedStatement, wait: number): Promise<T[]> {
  const deadline = Date.now() + Math.min(wait, MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    const { results } = await query.all<T>();
    if (results.length > 0 || Date.now() >= deadline) return results;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/** Marks messages as handled, given by inbox seq, by id, or both. */
export async function ackMessages(env: Env, recipient: string, { seqs = [], ids = [] }: { seqs?: unknown; ids?: unknown }) {
  if (!Array.isArray(seqs) || !Array.isArray(ids) || !seqs.every(Number.isSafeInteger) ||
    !ids.every((id) => typeof id === "string") || seqs.length + ids.length < 1 || seqs.length + ids.length > 100) {
    return fail(400, "give 1-100 messages as seqs (inbox seq numbers) or ids (message ids)");
  }
  const { meta } = await env.DB.prepare(
    `UPDATE messages SET acked_at = ?
      WHERE recipient = ? AND acked_at IS NULL
        AND (seq IN (SELECT value FROM json_each(?)) OR id IN (SELECT value FROM json_each(?)))`,
  ).bind(new Date().toISOString(), recipient, JSON.stringify(seqs), JSON.stringify(ids)).run();
  return { acked: meta.changes };
}
