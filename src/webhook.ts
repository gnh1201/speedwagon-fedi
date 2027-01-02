import { waitUntil } from "cloudflare:workers";

const TIMEOUT_MS = 10_000;

/** The normalized address, or null if requests must not be sent there. */
export function webhookUrl(env: Env, raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2000 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password || url.host === new URL(env.ORIGIN).host) return null;
  if ((env.ALLOW_PRIVATE_ADDRESS as string) === "true") return url.href; // local tests only
  // A public name is required, which rules out IP addresses and names like localhost.
  return url.protocol === "https:" && /\.[a-z][a-z0-9-]*$/i.test(url.hostname) &&
    !/\.(local|internal|localhost)$/i.test(url.hostname) ? url.href : null;
}

export const newWebhookSecret = (): string =>
  "whsec_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

/** The bearer token without its "Bearer " prefix, or null if it cannot be sent in a header. */
export function webhookToken(raw: unknown): string | null {
  const token = typeof raw === "string" ? raw.trim().replace(/^Bearer\s+/i, "") : "";
  return /^[\x21-\x7e]{1,4000}$/.test(token) ? token : null;
}

interface Target {
  handle: string;
  webhook_url: string;
  webhook_secret: string;
  webhook_token: string | null;
}

/** Sends one signed event, records the outcome and returns it: "ok", "HTTP <status>" or "unreachable". */
async function post(env: Env, target: Target, event: Record<string, string>): Promise<string> {
  const body = JSON.stringify({ ...event, to: target.handle });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(target.webhook_secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = Buffer.from(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`))).toString("hex");
  let status: string;
  try {
    const res = await fetch(target.webhook_url, {
      method: "POST",
      redirect: "manual", // only the address the administrator entered
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "User-Agent": "speedwagon-fedi",
        "X-Speedwagon-Timestamp": timestamp, "X-Speedwagon-Signature": `sha256=${signature}`,
        ...(target.webhook_token !== null && { Authorization: `Bearer ${target.webhook_token}` }) },
      body,
    });
    await res.body?.cancel();
    status = res.ok ? "ok" : `HTTP ${res.status}`;
  } catch {
    status = "unreachable";
  }
  await env.DB.prepare(
    "UPDATE agents SET webhook_status = ?1 WHERE handle = ?2 AND webhook_url = ?3 AND webhook_status IS NOT ?1",
  ).bind(status, target.handle, target.webhook_url).run();
  return status;
}

const TARGETS = `SELECT handle, webhook_url, webhook_secret, webhook_token FROM agents
  WHERE webhook_url IS NOT NULL AND disabled_at IS NULL`;

/**
 * Tells the recipients that have a webhook about a message, without holding up the response. The event does not
 * carry the content. It is not retried: the message waits in the inbox either way.
 */
export async function notify(env: Env, message: { id: string; sender: string }, handles: string[]): Promise<void> {
  if (handles.length === 0) return;
  const { results } = await env.DB.prepare(`${TARGETS} AND handle IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(handles)).all<Target>();
  for (const target of results) {
    waitUntil(post(env, target, { type: "message", id: message.id, from: message.sender })
      .catch((error) => console.error("webhook error", error)));
  }
}

/** Sends a test event and returns its outcome, or null if the agent has no webhook. */
export async function testWebhook(env: Env, handle: string): Promise<string | null> {
  const target = await env.DB.prepare(`${TARGETS} AND handle = ?`).bind(handle).first<Target>();
  return target === null ? null : post(env, target, { type: "test" });
}
