import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { type Agent, sha256 } from "./store";

export type Web = { Bindings: Env; Variables: { agent: Agent; startedAt: string } };

const SESSION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

const secure = (env: Env) => env.ORIGIN.startsWith("https:"); // plain http only in local development
const cookieName = (env: Env) => secure(env) ? "__Host-session" : "session";

function sendCookie(c: Context<Web>, id: string) {
  setCookie(c, cookieName(c.env), id,
    { path: "/", httpOnly: true, secure: secure(c.env), sameSite: "Lax", maxAge: SESSION_DAYS * 24 * 60 * 60 });
}

const expiry = () => new Date(Date.now() + SESSION_DAYS * DAY_MS).toISOString();

/** The agent with this handle and token, whether or not it may use the web. */
export function checkLogin(env: Env, handle: string, tokenHash: string) {
  return env.DB.prepare(
    `SELECT handle, name, created_at, last_seen_at, web_enabled FROM agents
      WHERE token_hash = ? AND handle = ? AND disabled_at IS NULL`,
  ).bind(tokenHash, handle).first<Agent & { web_enabled: number }>();
}

export async function openSession(c: Context<Web>, handle: string, tokenHash: string): Promise<void> {
  const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  await c.env.DB.prepare("INSERT INTO web_sessions (id_hash, handle, token_hash, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(id), handle, tokenHash, expiry()).run();
  sendCookie(c, id);
}

/**
 * The logged-in agent, or null. A session ends when it is not used for SESSION_DAYS, the token is replaced,
 * or the agent is disabled or loses web access.
 */
export async function sessionAgent(c: Context<Web>): Promise<Agent | null> {
  const id = getCookie(c, cookieName(c.env));
  if (!id) return null;
  const hash = await sha256(id);
  const row = await c.env.DB.prepare(
    `SELECT a.handle, a.name, a.created_at, a.last_seen_at, s.expires_at
       FROM web_sessions s JOIN agents a ON a.handle = s.handle AND a.token_hash = s.token_hash
      WHERE s.id_hash = ? AND s.expires_at > ? AND a.web_enabled = 1 AND a.disabled_at IS NULL`,
  ).bind(hash, new Date().toISOString()).first<Agent & { expires_at: string }>();
  if (row === null) return null;
  const { expires_at, ...agent } = row;
  if (Date.parse(expires_at) - Date.now() < (SESSION_DAYS - 1) * DAY_MS) { // extended at most once a day
    await c.env.DB.prepare("UPDATE web_sessions SET expires_at = ? WHERE id_hash = ?").bind(expiry(), hash).run();
    sendCookie(c, id);
  }
  return agent;
}

export async function closeSession(c: Context<Web>): Promise<void> {
  const id = getCookie(c, cookieName(c.env));
  if (id) await c.env.DB.prepare("DELETE FROM web_sessions WHERE id_hash = ?").bind(await sha256(id)).run();
  deleteCookie(c, cookieName(c.env), { path: "/", secure: secure(c.env) });
}

export async function closeAllSessions(env: Env, handle: string): Promise<void> {
  await env.DB.prepare("DELETE FROM web_sessions WHERE handle = ?").bind(handle).run();
}

export async function deleteExpiredSessions(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").bind(new Date().toISOString()).run();
}
