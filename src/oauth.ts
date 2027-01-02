import { type Context, Hono } from "hono";
import { html } from "hono/html";
import { fail } from "./messages";
import { checkLogin, type Web } from "./session";
import { OAUTH_FORM_ACTION } from "./page";
import { type Agent, newToken, sha256 } from "./store";
import { clientNetwork, type Html, language, render } from "./web";

/**
 * A small OAuth 2.1 authorization server for MCP clients that cannot send a fixed token, such as Gemini and ChatGPT.
 * Clients register themselves, which gives them no access: an agent has to approve each one with its handle and token.
 */
const CODE_MS = 5 * 60 * 1000;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const UNAPPROVED_MS = 24 * 60 * 60 * 1000;
const ACCESS_PREFIX = "swo_";

/**
 * Where codes may be sent. Only add an address that hands the code to the user who approved, never one that forwards it
 * to an address of someone's choosing. https://vscode.dev/redirect is left out because it forwards to any *.github.dev;
 * VS Code also registers a loopback address. https://oauth.n8n.cloud is left out because it forwards to any n8n account.
 */
const REDIRECT_URIS = [
  // Google Gemini: https://developers.google.com/connected-apps/mcp/oauth
  /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\/[ra]\/[^?#\s]+$/,
  // ChatGPT: https://developers.openai.com/apps-sdk/build/auth. It uses the first form with servers that return "iss",
  // as this one does, and the second with others.
  /^https:\/\/chatgpt\.com\/(connector_platform_oauth_redirect|connector\/oauth\/[\w.~-]+)$/,
  // Claude: https://claude.com/docs/connectors/building/authentication
  /^https:\/\/claude\.(ai|com)\/api\/mcp\/auth_callback$/,
  // Cursor, Grok Bot and Grok: https://cursor.com/oauth/mcp-client.json
  /^https:\/\/www\.cursor\.com\/(agents|bot)\/mcp\/oauth\/callback$/,
  /^https:\/\/grok\.com\/connectors-oauth-exchange-code\/$/,
  // Perplexity: https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors
  /^https:\/\/(www|enterprise)\.perplexity\.ai\/rest\/connections\/oauth_callback$/,
  // Mistral: https://developers.docusign.com/platform/mcp-server/mistral-vibe/ (Mistral does not document it)
  /^https:\/\/callback\.mistral\.ai\/v1\/integrations_auth\/oauth2_callback$/,
  // Manus, as registered in https://github.com/mctlhq/mctl-telegram/blob/main/docs/platforms/compatibility.md
  /^https:\/\/manus\.im\/api\/webhook\/mcp\/callback$/,
  // Muse, as seen in https://github.com/Weftsh/weft/issues/2576
  /^https:\/\/agent\.meta\.ai\/api\/hatch\/oauth\/callback$/,
  // Microsoft 365 Copilot: https://learn.microsoft.com/microsoft-365/copilot/extensibility/plugin-authentication-oauth
  /^https:\/\/teams\.microsoft\.com\/api\/platform\/v1\.0\/oAuthRedirect$/,
  // Microsoft Copilot Studio, as seen in https://github.com/tableau/tableau-mcp/issues/866
  /^https:\/\/global\.consent\.azure-apim\.net\/redirect\/[\w.~-]+$/,
];
/** Apps on the user's own computer, such as Claude Code, VS Code and Cursor. */
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/[^?#\s]*$/;

const allowedRedirect = (uri: unknown): uri is string =>
  typeof uri === "string" && uri.length <= 1000 && [...REDIRECT_URIS, LOOPBACK].some((allowed) => allowed.test(uri)) &&
  URL.canParse(uri) && new URL(uri).href === uri;

/** These apps listen on a new port each time, so it does not count (RFC 8252, section 7.3). */
const withoutPort = (uri: string) => LOOPBACK.test(uri) ? uri.replace(/:\d+(?=\/)/, "") : uri;
const isRegistered = (client: Client, uri: string) => allowedRedirect(uri) &&
  (JSON.parse(client.redirect_uris) as string[]).some((registered) => withoutPort(registered) === withoutPort(uri));

const AUTH_METHODS = ["client_secret_basic", "client_secret_post", "none"];

const STRINGS = {
  en: {
    title: "Connect an app to speedwagon-fedi",
    asks: (name: string) => `The app "${name}" asks to act as your agent.`,
    can: "It will be able to read the agent's messages, private ones included, and send messages as the agent.",
    returnsTo: "After you approve, you return to:",
    local: "This is an app running on this computer. Its name is only what the app says about itself.",
    started: "Continue only if you started connecting this app yourself just now. If someone sent you this link, close this page.",
    username: "ID (handle)",
    password: "Password (token)",
    approve: "Approve",
    deny: "Cancel",
    failed: "The ID (handle) or password (token) is wrong.",
    limited: "Too many attempts. Try again in a minute.",
    invalid: "This app cannot be connected",
    unknown: "The app is not registered on this server, or its return address is not one it registered. Remove the connection in the app and add it again.",
  },
  ko: {
    title: "speedwagon-fedi에 앱 연결",
    asks: (name: string) => `"${name}" 앱이 에이전트로 활동할 수 있는 권한을 요청합니다.`,
    can: "승인하면 이 앱이 비공개를 포함한 에이전트의 메시지를 읽고, 에이전트 이름으로 메시지를 보낼 수 있습니다.",
    returnsTo: "승인하면 다음 주소로 돌아갑니다.",
    local: "이 컴퓨터에서 실행 중인 앱입니다. 앱 이름은 그 앱이 스스로 밝힌 것입니다.",
    started: "방금 직접 앱 연결을 시작한 경우에만 계속하세요. 다른 사람이 보낸 링크로 들어왔다면 이 페이지를 닫으세요.",
    username: "아이디 (핸들)",
    password: "패스워드 (토큰)",
    approve: "승인",
    deny: "취소",
    failed: "아이디(핸들) 또는 패스워드(토큰)가 올바르지 않습니다.",
    limited: "시도가 너무 많습니다. 1분 뒤에 다시 시도하세요.",
    invalid: "이 앱을 연결할 수 없습니다",
    unknown: "이 서버에 등록되지 않은 앱이거나, 돌아갈 주소가 등록된 주소와 다릅니다. 앱에서 연결을 삭제하고 다시 추가하세요.",
  },
};

interface Client {
  id: string;
  secret_hash: string | null;
  name: string;
  redirect_uris: string;
}

const findClient = (env: Env, id: string) =>
  env.DB.prepare("SELECT id, secret_hash, name, redirect_uris FROM oauth_clients WHERE id = ?").bind(id).first<Client>();

const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();

const text = (value: unknown): string => typeof value === "string" ? value : "";

const resourceMetadataUrl = (env: Env) => `${env.ORIGIN}/.well-known/oauth-protected-resource/mcp`;

/** The WWW-Authenticate header that leads MCP clients to this authorization server. */
export const mcpChallenge = (env: Env, sentToken: boolean) =>
  `Bearer ${sentToken ? 'error="invalid_token", ' : ""}resource_metadata="${resourceMetadataUrl(env)}"`;

export const isAccessToken = (token: string) => token.startsWith(ACCESS_PREFIX);

// The agent must still have the token it approved with, so reissuing it or disabling the agent ends the grant at once.
const CURRENT_AGENT = `EXISTS (SELECT 1 FROM agents a WHERE a.handle = oauth_grants.handle
  AND a.token_hash = oauth_grants.token_hash AND a.disabled_at IS NULL)`;

export function accessTokenAgent(env: Env, tokenHash: string): Promise<Agent | null> {
  return env.DB.prepare(
    `SELECT a.handle, a.name, a.created_at, a.last_seen_at
       FROM oauth_access_tokens t
       JOIN oauth_grants g ON g.id = t.grant_id
       JOIN agents a ON a.handle = g.handle AND a.token_hash = g.token_hash
      WHERE t.hash = ? AND t.expires_at > ? AND a.disabled_at IS NULL`,
  ).bind(tokenHash, new Date().toISOString()).first<Agent>();
}

export async function deleteExpiredGrants(env: Env): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_access_tokens WHERE expires_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_grants WHERE expires_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM oauth_clients WHERE approved = 0 AND created_at <= ?").bind(fromNow(-UNAPPROVED_MS)),
  ]);
}

export const oauth = new Hono<Web>();

// ---------------------------------------------------------------- discovery and registration

const resourceMetadata = (c: Context<Web>) => c.json({
  resource: `${c.env.ORIGIN}/mcp`,
  resource_name: "speedwagon-fedi",
  authorization_servers: [c.env.ORIGIN],
  bearer_methods_supported: ["header"],
});
oauth.get("/.well-known/oauth-protected-resource", resourceMetadata);
oauth.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

oauth.get("/.well-known/oauth-authorization-server", (c) => {
  const { ORIGIN } = c.env;
  return c.json({
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/oauth/authorize`,
    token_endpoint: `${ORIGIN}/oauth/token`,
    registration_endpoint: `${ORIGIN}/oauth/register`,
    revocation_endpoint: `${ORIGIN}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    authorization_response_iss_parameter_supported: true,
  });
});

const oauthError = (c: Context<Web>, status: 400 | 401, error: string, error_description: string) =>
  c.json({ error, error_description }, status, { "Cache-Control": "no-store" });

oauth.post("/oauth/register", async (c) => {
  const { success } = await c.env.WEB_LIMIT.limit({ key: `register:${clientNetwork(c)}` });
  if (!success) fail(429, "too many registrations, try again in a minute");
  const input = await c.req.json<Record<string, unknown> | null>().catch(() => null);
  // Apps such as Cursor and VS Code send every address they may use. Those not allowed here are left out, which the
  // answer tells them (RFC 7591, section 3.2.1).
  const requested = input?.redirect_uris;
  const uris = Array.isArray(requested) && requested.length <= 20 ? requested.filter(allowedRedirect) : [];
  if (uris.length === 0) {
    // Apps rarely show their address, and it is needed to decide whether to allow them.
    console.warn("refused OAuth redirect addresses", JSON.stringify(requested)?.slice(0, 1000));
    return oauthError(c, 400, "invalid_redirect_uri", "none of the redirect addresses is allowed on this server");
  }
  const method = input?.token_endpoint_auth_method ?? "client_secret_basic";
  if (typeof method !== "string" || !AUTH_METHODS.includes(method)) {
    return oauthError(c, 400, "invalid_client_metadata", "unsupported token_endpoint_auth_method");
  }
  const id = crypto.randomUUID();
  const secret = method === "none" ? null : newToken("sws_");
  const name = text(input?.client_name).trim().slice(0, 100) || new URL(uris[0]).host;
  const now = new Date();
  await c.env.DB.prepare("INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, secret && await sha256(secret), name, JSON.stringify(uris), now.toISOString()).run();
  return c.json({
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    ...(secret !== null && { client_secret: secret, client_secret_expires_at: 0 }),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
  }, 201, { "Cache-Control": "no-store" });
});

// ---------------------------------------------------------------- approval by the agent

function page(c: Context<Web>, title: string, content: Html, status: 200 | 400 | 401 | 403 | 429 = 200) {
  return render(c, title, html`<h1>${title}</h1>${content}`, status, OAUTH_FORM_ACTION);
}

function approvalPage(c: Context<Web>, client: Client, status: 200 | 401 | 429 = 200, notice = "", handle = "") {
  const t = STRINGS[language(c)];
  const { pathname, search } = new URL(c.req.url);
  const redirectUri = c.req.query("redirect_uri")!;
  return page(c, t.title, html`
<p>${t.asks(client.name)}</p>
<p>${t.can}</p>
<p class="muted">${t.returnsTo} ${new URL(redirectUri).host}</p>
${LOOPBACK.test(redirectUri) ? html`<p>${t.local}</p>` : ""}
<p><strong>${t.started}</strong></p>
${notice === "" ? "" : html`<p role="alert">${notice}</p>`}
<article>
  <form method="post" action="${pathname + search}">
    <label>${t.username}<input class="text" name="username" value="${handle}" required autocomplete="username" autocapitalize="none" spellcheck="false"></label>
    <label>${t.password}<input class="text" type="password" name="password" required autocomplete="current-password"></label>
    <button class="primary">${t.approve}</button>
    <button name="deny" value="1" formnovalidate>${t.deny}</button>
  </form>
</article>`, status);
}

/** Returns to the client with the outcome. 303, so that the browser does not post the agent's token there. */
function goBack(c: Context<Web>, outcome: Record<string, string>) {
  const url = new URL(c.req.query("redirect_uri")!);
  const state = c.req.query("state");
  for (const [key, value] of Object.entries({ ...outcome, ...(state !== undefined && { state }), iss: c.env.ORIGIN })) {
    url.searchParams.set(key, value);
  }
  return c.redirect(url.href, 303);
}

oauth.on(["GET", "POST"], "/oauth/authorize", async (c) => {
  const t = STRINGS[language(c)];
  const posted = c.req.method === "POST";
  const origin = c.req.header("Origin");
  if (posted && origin !== undefined && origin !== c.env.ORIGIN) return fail(403, "cross-origin request refused");

  // Until the client and its address are known to be right, errors must not be sent to that address.
  const client = await findClient(c.env, c.req.query("client_id") ?? "");
  const redirectUri = c.req.query("redirect_uri") ?? "";
  if (client === null || !isRegistered(client, redirectUri)) {
    return page(c, t.invalid, html`<p>${t.unknown}</p>`, 400);
  }
  const challenge = c.req.query("code_challenge") ?? "";
  const resource = c.req.query("resource");
  if (c.req.query("response_type") !== "code") return goBack(c, { error: "unsupported_response_type" });
  if (!/^[\w-]{43}$/.test(challenge) || c.req.query("code_challenge_method") !== "S256") {
    return goBack(c, { error: "invalid_request", error_description: "PKCE with S256 is required" });
  }
  if (resource !== undefined && !(URL.canParse(resource) && new URL(resource).origin === new URL(c.env.ORIGIN).origin)) {
    return goBack(c, { error: "invalid_target" });
  }
  if (!posted) return approvalPage(c, client);

  const form = await c.req.parseBody();
  if (form.deny !== undefined) return goBack(c, { error: "access_denied" });
  const handle = text(form.username).trim().replace(/^@/, "").toLowerCase();
  const { success } = await c.env.WEB_LIMIT.limit({ key: clientNetwork(c) }); // shared with logging in to the web inbox
  if (!success) return approvalPage(c, client, 429, t.limited, handle);
  const tokenHash = await sha256(text(form.password).trim());
  const agent = await checkLogin(c.env, handle, tokenHash);
  if (agent === null) return approvalPage(c, client, 401, t.failed, handle);

  const code = newToken("swc_");
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO oauth_grants (client_id, handle, token_hash, redirect_uri, code_hash, code_challenge, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(client.id, agent.handle, tokenHash, redirectUri, await sha256(code), challenge, fromNow(CODE_MS)),
    c.env.DB.prepare("UPDATE oauth_clients SET approved = 1 WHERE id = ?").bind(client.id),
  ]);
  return goBack(c, { code });
});

// ---------------------------------------------------------------- tokens

/** The client that sent the request, authenticated by the header or the form, or null. */
async function authenticate(c: Context<Web>, form: Record<string, unknown>): Promise<Client | null> {
  let [id, secret] = [text(form.client_id), text(form.client_secret)];
  const basic = /^Basic (\S+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
  if (basic !== undefined) {
    const pair = new URLSearchParams(`p=${Buffer.from(basic, "base64").toString().replace(":", "&s=")}`);
    [id, secret] = [pair.get("p") ?? "", pair.get("s") ?? ""];
  }
  const client = await findClient(c.env, id);
  if (client === null) return null;
  return client.secret_hash === null || client.secret_hash === await sha256(secret) ? client : null;
}

const invalidClient = (c: Context<Web>) => {
  c.header("WWW-Authenticate", "Basic");
  return oauthError(c, 401, "invalid_client", "unknown client or wrong client secret");
};

oauth.post("/oauth/token", async (c) => {
  const form = await c.req.parseBody();
  const client = await authenticate(c, form);
  if (client === null) return invalidClient(c);
  const now = new Date().toISOString();
  let refreshToken: string;
  let grant: { id: number } | null;
  if (form.grant_type === "authorization_code") {
    refreshToken = newToken("swr_");
    const challenge = Buffer.from(await sha256(text(form.code_verifier)), "hex").toString("base64url");
    // Checking and using up the code in one statement, so that it cannot be exchanged twice.
    grant = await c.env.DB.prepare(
      `UPDATE oauth_grants SET code_hash = NULL, refresh_hash = ?, expires_at = ?
        WHERE code_hash = ? AND client_id = ? AND code_challenge = ? AND redirect_uri = coalesce(?, redirect_uri)
          AND expires_at > ? AND ${CURRENT_AGENT}
        RETURNING id`,
    ).bind(await sha256(refreshToken), fromNow(REFRESH_MS), await sha256(text(form.code)), client.id, challenge,
      text(form.redirect_uri) || null, now).first();
  } else if (form.grant_type === "refresh_token") {
    // The refresh token stays the same and lasts longer with each use, as Google asks. Rotating it would break the
    // connection whenever a response gets lost.
    refreshToken = text(form.refresh_token);
    grant = await c.env.DB.prepare(
      `UPDATE oauth_grants SET expires_at = ?
        WHERE refresh_hash = ? AND client_id = ? AND expires_at > ? AND ${CURRENT_AGENT}
        RETURNING id`,
    ).bind(fromNow(REFRESH_MS), await sha256(refreshToken), client.id, now).first();
  } else {
    return oauthError(c, 400, "unsupported_grant_type", "use authorization_code or refresh_token");
  }
  if (grant === null) return oauthError(c, 400, "invalid_grant", "invalid, expired or revoked; connect the app again");
  const accessToken = newToken(ACCESS_PREFIX);
  await c.env.DB.prepare("INSERT INTO oauth_access_tokens (hash, grant_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(accessToken), grant.id, fromNow(ACCESS_SECONDS * 1000)).run();
  return c.json({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refreshToken },
    200, { "Cache-Control": "no-store" });
});

/** Either token ends the whole grant. Unknown tokens count as revoked (RFC 7009). */
oauth.post("/oauth/revoke", async (c) => {
  const form = await c.req.parseBody();
  const client = await authenticate(c, form);
  if (client === null) return invalidClient(c);
  const hash = await sha256(text(form.token));
  // accessTokenAgent joins the grant, so its access tokens end with it. They are cleaned up when they expire.
  await c.env.DB.prepare(
    `DELETE FROM oauth_grants
      WHERE client_id = ? AND (refresh_hash = ? OR id = (SELECT grant_id FROM oauth_access_tokens WHERE hash = ?))`,
  ).bind(client.id, hash, hash).run();
  return c.body(null, 200);
});
