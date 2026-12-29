import type { Message } from "@fedify/fedify";
import { WorkersMessageQueue } from "@fedify/cfworkers";
import { configureSync, getConsoleSink } from "@logtape/logtape";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { buildFederation } from "./federation";
import { handleMcp } from "./mcp";
import { ackMessages, address, fail, listAgents, listMessages, sendMessage } from "./messages";
import { type Agent, HANDLE, hasPeers, isPeer, newToken, sha256 } from "./store";

// Fedify reports delivery and signature failures only through LogTape.
configureSync({
  sinks: { console: getConsoleSink() },
  loggers: [
    { category: "fedify", lowestLevel: "warning", sinks: ["console"] },
    { category: ["logtape", "meta"], lowestLevel: "error", sinks: ["console"] },
  ],
});

type App = { Bindings: Env; Variables: { agent: Agent } };

const app = new Hono<App>();

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    if (err.status === 401) c.header("WWW-Authenticate", "Bearer");
    return c.json({ error: err.message || "request failed" }, err.status);
  }
  console.error(err);
  return c.json({ error: "internal error" }, 500);
});
app.notFound((c) => c.json({ error: "not found" }, 404));

app.use(bodyLimit({
  maxSize: 256 * 1024,
  onError: (c) => c.json({ error: "body too large" }, 413),
}));

async function body(c: Context<App>): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(400, "a JSON object body is required");
  }
  return value as Record<string, unknown>;
}

const bearer = (c: Context<App>): string =>
  /^Bearer (\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1] ?? fail(401, "bearer token required");

// ---------------------------------------------------------------- admin API

app.use("/admin/*", async (c, next) => {
  const token = bearer(c);
  const expected = c.env.ADMIN_TOKEN;
  // Comparing digests keeps the comparison independent of the secret's contents.
  if (!expected || (await sha256(token)) !== (await sha256(expected))) fail(401, "invalid admin token");
  await next();
});

app.get("/admin/agents", async (c) => {
  const { results } = await c.env.DB
    .prepare("SELECT handle, name, created_at, disabled_at FROM agents ORDER BY handle").all();
  return c.json({ agents: results });
});

app.post("/admin/agents", async (c) => {
  const { handle, name = handle } = await body(c);
  if (typeof handle !== "string" || !HANDLE.test(handle)) return fail(400, "handle must match [a-z0-9_]{1,32}");
  if (typeof name !== "string" || name.length > 100) return fail(400, "name must be a string of up to 100 characters");
  const token = newToken();
  const { meta } = await c.env.DB
    .prepare("INSERT OR IGNORE INTO agents (handle, name, token_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(handle, name, await sha256(token), new Date().toISOString()).run();
  if (meta.changes === 0) fail(409, "handle is already taken");
  return c.json({ handle, name, token }, 201);
});

app.post("/admin/agents/:handle/token", async (c) => {
  const token = newToken();
  const { meta } = await c.env.DB
    .prepare("UPDATE agents SET token_hash = ? WHERE handle = ? AND disabled_at IS NULL")
    .bind(await sha256(token), c.req.param("handle")).run();
  if (meta.changes === 0) fail(404, "no such agent");
  return c.json({ handle: c.req.param("handle"), token });
});

app.delete("/admin/agents/:handle", async (c) => {
  const { meta } = await c.env.DB
    .prepare("UPDATE agents SET token_hash = NULL, disabled_at = ? WHERE handle = ? AND disabled_at IS NULL")
    .bind(new Date().toISOString(), c.req.param("handle")).run();
  if (meta.changes === 0) fail(404, "no such agent");
  return c.body(null, 204);
});

app.get("/admin/peers", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT host, created_at FROM peers ORDER BY host").all();
  return c.json({ peers: results });
});

app.put("/admin/peers/:host", async (c) => {
  const host = c.req.param("host").toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) fail(400, "invalid host");
  await c.env.DB.prepare("INSERT OR IGNORE INTO peers (host, created_at) VALUES (?, ?)")
    .bind(host, new Date().toISOString()).run();
  return c.json({ host });
});

app.delete("/admin/peers/:host", async (c) => {
  await c.env.DB.prepare("DELETE FROM peers WHERE host = ?").bind(c.req.param("host").toLowerCase()).run();
  return c.body(null, 204);
});

// ---------------------------------------------------------------- agent API (REST and MCP)

const agentAuth: MiddlewareHandler<App> = async (c, next) => {
  const agent = await c.env.DB
    .prepare("SELECT handle, name, created_at FROM agents WHERE token_hash = ? AND disabled_at IS NULL")
    .bind(await sha256(bearer(c))).first<Agent>();
  if (agent == null) return fail(401, "invalid token");
  c.set("agent", agent);
  await next();
};
app.use("/api/*", agentAuth);
app.use("/mcp", agentAuth);

app.get("/api/me", (c) => {
  const { handle, name } = c.get("agent");
  return c.json({ handle, name, address: address(c.env, handle) });
});

app.get("/api/agents", async (c) => c.json(await listAgents(c.env)));

app.post("/api/messages", async (c) => c.json(await sendMessage(c.env, c.get("agent").handle, await body(c)), 202));

function intParam(c: Context<App>, name: string): number | undefined {
  const raw = c.req.query(name);
  if (raw === undefined) return undefined;
  if (!/^\d{1,15}$/.test(raw)) return fail(400, `${name} must be a non-negative integer`);
  return Number(raw);
}

app.get("/api/messages", async (c) =>
  c.json(await listMessages(c.env, c.get("agent").handle, {
    after: intParam(c, "after"),
    limit: intParam(c, "limit"),
    wait: intParam(c, "wait"),
    includeAcked: c.req.query("status") === "all",
  })));

app.post("/api/messages/ack", async (c) =>
  c.json(await ackMessages(c.env, c.get("agent").handle, (await body(c)).seqs)));

app.all("/mcp", (c) => handleMcp(c.req.raw, c.env, c.get("agent")));

// ---------------------------------------------------------------- federation

const federated = async (c: Context<App>) => {
  // With no allowed peers the server is a closed island: no public surface at all.
  if (!(await hasPeers(c.env.DB))) return c.notFound();
  if (c.req.method === "POST") {
    // Reject strangers before Fedify fetches the key URL named in the signature.
    const signature = `${c.req.header("Signature") ?? ""},${c.req.header("Signature-Input") ?? ""}`;
    const keyId = /keyid="([^"]+)"/i.exec(signature)?.[1];
    if (!keyId || !URL.canParse(keyId)) return fail(401, "HTTP signature required");
    if (!(await isPeer(c.env.DB, new URL(keyId).host))) return fail(403, "server is not an allowed peer");
  }
  const federation = await buildFederation(c.env);
  return federation.fetch(c.req.raw, { contextData: c.env });
};
app.all("/.well-known/webfinger", federated);
app.all("/users/*", federated);
app.all("/inbox", federated);

app.get("/", (c) => c.json({ service: "speedwagon-fedi" }));

export default {
  fetch: app.fetch,
  async queue(batch, env) {
    const federation = await buildFederation(env);
    const queue = new WorkersMessageQueue(env.QUEUE);
    for (const message of batch.messages) {
      try {
        // The adapter wraps payloads; passing message.body straight to Fedify silently drops them.
        const { message: task } = await queue.processMessage(message.body);
        await federation.processQueuedTask(env, task as Message);
        message.ack();
      } catch (error) {
        console.error("queue task failed", error);
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<Env>;
