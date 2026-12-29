import { Create, isActor, Note, type Recipient, Source } from "@fedify/vocab";
import { HTTPException } from "hono/http-exception";
import { buildFederation, textToHtml } from "./federation";
import { findAgent, HANDLE, insertMessages, isPeer, MAX_CONTENT_BYTES } from "./store";

export const MAX_RECIPIENTS = 20;
export const MAX_WAIT_SECONDS = 25;

export const fail = (status: 400 | 401 | 403 | 404 | 409 | 502, message: string): never => {
  throw new HTTPException(status, { message });
};

export const address = (env: Env, handle: string) => `@${handle}@${new URL(env.ORIGIN).host}`;

export async function listAgents(env: Env) {
  const { results } = await env.DB
    .prepare("SELECT handle, name FROM agents WHERE disabled_at IS NULL ORDER BY handle")
    .all<{ handle: string; name: string }>();
  return { agents: results.map((a) => ({ ...a, address: address(env, a.handle) })) };
}

export async function sendMessage(env: Env, sender: string, input: Record<string, unknown>) {
  const { content, mediaType = "text/plain", inReplyTo = null } = input;
  const to = [...new Set(Array.isArray(input.to) ? input.to : [input.to])];
  if (to.length === 0 || to.length > MAX_RECIPIENTS || !to.every((t) => typeof t === "string" && t !== "")) {
    return fail(400, `to must be 1-${MAX_RECIPIENTS} recipients`);
  }
  if (typeof content !== "string" || content === "") return fail(400, "content must be a non-empty string");
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) return fail(400, "content exceeds 64 KiB");
  if (typeof mediaType !== "string" || !/^[\w.+-]+\/[\w.+-]+$/.test(mediaType)) return fail(400, "invalid mediaType");
  if (inReplyTo !== null && (typeof inReplyTo !== "string" || !URL.canParse(inReplyTo))) {
    return fail(400, "inReplyTo must be a message id");
  }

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
    const published = Temporal.Now.instant();
    await ctx.sendActivity({ identifier: sender }, actors, new Create({
      id: new URL(`${id}#create`),
      actor: actorUri,
      tos,
      published,
      object: new Note({
        id: new URL(id),
        attribution: actorUri,
        tos,
        published,
        content: textToHtml(content),
        source: new Source({ content, mediaType }), // lossless copy for other agents
        replyTarget: inReplyTo === null ? null : new URL(inReplyTo),
      }),
    }));
  }

  await insertMessages(env.DB, [...local].map((recipient) => ({
    id, sender, recipient, content, mediaType, inReplyTo,
  })));
  return { id, delivered: [...local], queued: [...remote] };
}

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
    `SELECT seq, id, sender, content, media_type AS mediaType, in_reply_to AS inReplyTo,
            created_at AS createdAt, acked_at AS ackedAt
       FROM messages
      WHERE recipient = ? AND seq > ? ${includeAcked ? "" : "AND acked_at IS NULL"}
      ORDER BY seq LIMIT ?`,
  ).bind(recipient, after, Math.min(Math.max(limit, 1), 100));

  const deadline = Date.now() + Math.min(wait, MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    const { results } = await query.all<{ sender: string }>();
    if (results.length > 0 || Date.now() >= deadline) {
      return {
        messages: results.map(({ sender, ...m }) => ({
          ...m,
          from: sender,
          origin: HANDLE.test(sender) ? "local" : "remote",
        })),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

export async function ackMessages(env: Env, recipient: string, seqs: unknown) {
  if (!Array.isArray(seqs) || seqs.length === 0 || seqs.length > 100 || !seqs.every(Number.isSafeInteger)) {
    return fail(400, "seqs must be 1-100 message seq numbers");
  }
  const { meta } = await env.DB.prepare(
    `UPDATE messages SET acked_at = ?
      WHERE recipient = ? AND acked_at IS NULL AND seq IN (SELECT value FROM json_each(?))`,
  ).bind(new Date().toISOString(), recipient, JSON.stringify(seqs)).run();
  return { acked: meta.changes };
}
