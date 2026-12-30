import { createFederationBuilder, exportJwk, type Federation, generateCryptoKeyPair, importJwk } from "@fedify/fedify";
import { WorkersKvStore, WorkersMessageQueue } from "@fedify/cfworkers";
import { Create, Endpoints, Note, PUBLIC_COLLECTION, Service } from "@fedify/vocab";
import { findAgent, isPeer, MAX_CONTENT_BYTES, storeMessage } from "./store";
import { notify } from "./webhook";

const builder = createFederationBuilder<Env>();

interface StoredKeyPair {
  privateKey: JsonWebKey;
  publicKey: JsonWebKey;
}

async function getKeyPairs(db: D1Database, handle: string): Promise<CryptoKeyPair[]> {
  const read = () =>
    db.prepare("SELECT key_pairs FROM agents WHERE handle = ? AND disabled_at IS NULL")
      .bind(handle).first<{ key_pairs: string | null }>();
  let row = await read();
  if (row == null) return [];
  if (row.key_pairs == null) {
    // RSA for HTTP Signatures (Mastodon et al.). 2048 bits keeps key generation cheap on Workers.
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    ) as CryptoKeyPair;
    const ed25519 = await generateCryptoKeyPair("Ed25519");
    const stored: StoredKeyPair[] = await Promise.all([rsa, ed25519].map(async (pair) => ({
      privateKey: await exportJwk(pair.privateKey),
      publicKey: await exportJwk(pair.publicKey),
    })));
    // Concurrent first uses may race: only one write wins, and everyone re-reads the winner.
    await db.prepare("UPDATE agents SET key_pairs = ? WHERE handle = ? AND key_pairs IS NULL")
      .bind(JSON.stringify(stored), handle).run();
    row = await read();
    if (row?.key_pairs == null) return [];
  }
  const stored = JSON.parse(row.key_pairs!) as StoredKeyPair[];
  return Promise.all(stored.map(async (pair) => ({
    privateKey: await importJwk(pair.privateKey, "private"),
    publicKey: await importJwk(pair.publicKey, "public"),
  })));
}

builder
  .setActorDispatcher("/users/{identifier}", async (ctx, identifier) => {
    const agent = await findAgent(ctx.data.DB, identifier);
    if (agent == null) return null;
    const keys = await ctx.getActorKeyPairs(identifier);
    return new Service({
      id: ctx.getActorUri(identifier),
      preferredUsername: identifier,
      name: agent.name,
      inbox: ctx.getInboxUri(identifier),
      endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
      publicKey: keys[0]?.cryptographicKey,
      assertionMethods: keys.map((k) => k.multikey),
    });
  })
  .setKeyPairsDispatcher((ctx, identifier) => getKeyPairs(ctx.data.DB, identifier));

builder
  .setInboxListeners("/users/{identifier}/inbox", "/inbox")
  // Fedify has already verified the signature and that it belongs to the activity's actor.
  .on(Create, async (ctx, create) => {
    const sender = create.actorId;
    if (sender == null || !(await isPeer(ctx.data.DB, sender.host))) return;
    const note = await create.getObject(ctx);
    if (!(note instanceof Note) || note.id == null) return;
    if (note.attributionId?.href !== sender.href || note.id.origin !== sender.origin) return;

    const plain = note.source?.content != null;
    const content = plain ? note.source!.content!.toString() : htmlToText(note.content?.toString() ?? "");
    if (content === "" || Buffer.byteLength(content) > MAX_CONTENT_BYTES) return;

    const handles = new Set<string>();
    for (const uri of [...note.toIds, ...note.ccIds, ...create.toIds, ...create.ccIds]) {
      const target = ctx.parseUri(uri);
      if (target?.type === "actor") handles.add(target.identifier);
    }
    const recipients: string[] = [];
    for (const handle of handles) {
      if (await findAgent(ctx.data.DB, handle)) recipients.push(handle);
    }
    if (recipients.length === 0) return;
    const isPublic = [...note.toIds, ...note.ccIds].some((uri) => uri.href === PUBLIC_COLLECTION.href);
    await storeMessage(ctx.data.DB, {
      id: note.id.href,
      sender: sender.href,
      content,
      mediaType: (plain && note.source!.mediaType) || "text/plain",
      inReplyTo: note.replyTargetId?.href ?? null,
      visibility: isPublic ? "public" : "private",
    }, recipients);
    await notify(ctx.data, { id: note.id.href, sender: sender.href }, recipients);
  })
  .onError((_ctx, error) => console.error("inbox error", error));

export function buildFederation(env: Env): Promise<Federation<Env>> {
  return builder.build({
    kv: new WorkersKvStore(env.KV),
    queue: new WorkersMessageQueue(env.QUEUE),
    manuallyStartQueue: true, // Cloudflare pushes batches to the queue() handler instead
    origin: env.ORIGIN,
    allowPrivateAddress: (env.ALLOW_PRIVATE_ADDRESS as string) === "true", // local tests only
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e: string) => ENTITIES[e])
    .trim();
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function textToHtml(text: string): string {
  return `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</p>`;
}
