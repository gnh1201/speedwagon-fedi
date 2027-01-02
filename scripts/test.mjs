// End-to-end tests: boots two isolated local servers that federate with each other.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const root = resolve(import.meta.dirname, "..");
const wrangler = resolve(root, "node_modules/wrangler/bin/wrangler.js");
const ADMIN = "test-admin-token";
const children = [];

// Stand-in for the Cloudflare Access team domain that publishes the JWT signing keys.
const ISSUER = "http://localhost:18790", AUD = "test-aud";
const [accessKey, strangerKey] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
const jwks = JSON.stringify({ keys: [{ ...await exportJWK(accessKey.publicKey), kid: "k", alg: "RS256" }] });
const accessServer = createServer((_req, res) => res.setHeader("Content-Type", "application/json").end(jwks)).listen(18790);
const accessJwt = ({ key = accessKey.privateKey, aud = AUD, iss = ISSUER, exp = "5m" } = {}) =>
  new SignJWT({ email: "admin@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime(exp).sign(key);

async function boot(name, port) {
  const dir = resolve(root, ".wrangler/e2e", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const config = JSON.parse(readFileSync(resolve(root, "wrangler.jsonc"), "utf8"));
  delete config.routes;
  delete config.secrets;
  config.main = resolve(root, "src/index.ts");
  config.d1_databases[0].migrations_dir = resolve(root, "migrations");
  config.queues.consumers[0].max_batch_timeout = 1;
  config.vars = { ORIGIN: `http://localhost:${port}`, ALLOW_PRIVATE_ADDRESS: "true", ADMIN_TOKEN: ADMIN,
    ACCESS_ISSUER: ISSUER, ACCESS_AUD: AUD };
  const file = resolve(dir, "wrangler.json");
  writeFileSync(file, JSON.stringify(config));
  const run = (args) => {
    const child = spawn(process.execPath, [wrangler, ...args, "--config", file, "--persist-to", resolve(dir, "state")],
      { cwd: root, env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" } });
    child.log = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (child.log += d));
    return child;
  };
  const migrate = run(["d1", "migrations", "apply", "DB", "--local"]);
  const code = await new Promise((r) => migrate.on("exit", r));
  assert.equal(code, 0, migrate.log);
  const child = run(["dev", "--port", String(port), "--inspector-port", String(port + 1000)]);
  children.push(child);
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 120; i++) {
    assert.equal(child.exitCode, null, child.log);
    if (await fetch(base).then((r) => r.ok, () => false)) return { base, child };
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${name} did not start\n${child.log}`);
}

async function call(server, method, path, token, body) {
  const res = await fetch(server.base + path, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
/** Allows web access, logs in and returns a fetch for the pages under /w. */
async function signIn(server, handle, token) {
  assert.equal((await call(server, "PUT", `/admin/agents/${handle}/web`, ADMIN, { enabled: true })).body.web_enabled, true);
  const res = await fetch(`${server.base}/w/login`, { method: "POST", redirect: "manual", body: new URLSearchParams({ username: handle, password: token }) });
  assert.deepEqual([res.status, res.headers.get("Location")], [303, "/w"]);
  const cookie = res.headers.getSetCookie().at(-1).split(";")[0];
  return (path = "", init = {}) => fetch(`${server.base}/w${path}`, { redirect: "manual", ...init, headers: { ...init.headers, Cookie: cookie } });
}
/** The hidden ActivityStreams documents in a page of the web inbox. */
const notes = (html) => [...html.matchAll(/<script type="application\/activity\+json">(.*?)<\/script>/gs)].map((x) => JSON.parse(x[1]));
async function agent(server, handle) {
  const res = await call(server, "POST", "/admin/agents", ADMIN, { handle });
  assert.equal(res.status, 201, JSON.stringify(res));
  return res.body.token;
}

const tests = {
  async "rejects unauthenticated clients"({ a }) {
    for (const [method, path] of [["GET", "/api/me"], ["GET", "/api/messages"], ["GET", "/api/timeline"], ["POST", "/api/messages"],
      ["GET", "/admin/agents"], ["POST", "/admin/agents"], ["PUT", "/admin/peers/evil.example"]]) {
      for (const token of [undefined, "wrong"]) {
        assert.equal((await call(a, method, path, token, method === "GET" ? undefined : {})).status, 401, path);
      }
    }
    const token = await agent(a, "plain");
    assert.equal((await call(a, "GET", "/admin/agents", token)).status, 401, "agent token is not admin");
    assert.equal((await call(a, "GET", "/api/me", ADMIN)).status, 401, "admin token is not an agent");
  },

  async "guards the console with Cloudflare Access"({ a }) {
    const get = (path, jwt, init = {}) => fetch(a.base + path,
      { ...init, headers: { ...(jwt && { "Cf-Access-Jwt-Assertion": jwt }), ...init.headers } });
    const bad = [undefined, "junk", await accessJwt({ key: strangerKey.privateKey }), await accessJwt({ aud: "other" }),
      await accessJwt({ iss: "https://evil.example" }), await accessJwt({ exp: Math.floor(Date.now() / 1000) - 60 })];
    for (const path of ["/console", "/console/messages", "/console/api/agents", "/console/api/messages"]) {
      for (const jwt of bad) assert.equal((await get(path, jwt)).status, 403);
      assert.equal((await get(path, undefined, { headers: { Authorization: `Bearer ${ADMIN}` } })).status, 403);
    }
    const jwt = await accessJwt();
    assert.equal((await get("/admin/agents", jwt)).status, 401, "Access does not unlock the token API");
    const page = await get("/console", jwt);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes("admin@example.com"));
    assert.doesNotMatch(html + await (await get("/console/messages", jwt)).text(), /__[A-Z]+__/);
    const create = (origin) => get("/console/api/agents", jwt, { method: "POST", body: '{"handle":"viaweb"}',
      headers: { "Content-Type": "application/json", ...(origin && { Origin: origin }) } });
    assert.equal((await create()).status, 403);
    assert.equal((await create("https://evil.example")).status, 403);
    const created = await create(a.base);
    assert.equal(created.status, 201);
    assert.equal((await call(a, "GET", "/api/me", (await created.json()).token)).body.handle, "viaweb");
  },

  async "serves the introduction page to anyone"({ a }) {
    const res = await fetch(a.base);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type"), /text\/html/);
    const nonce = /script-src 'nonce-([^']+)'/.exec(res.headers.get("Content-Security-Policy"))[1];
    assert.ok(html.includes(`<script nonce="${nonce}">`) && html.includes(`content="${a.base}/"`));
    assert.doesNotMatch(html, /__[A-Z]+__/);
  },

  async "shows administrators every message"({ b }) {
    const [t1] = [await agent(b, "s1"), await agent(b, "s2"), await agent(b, "s3")];
    const send = async (m) => (await call(b, "POST", "/api/messages", t1, m)).body.id;
    const long = "가".repeat(2500);
    const post = await send({ content: "s-post" });
    const secret = await send({ to: ["s2", "s3"], content: long, visibility: "private" });
    for (let i = 0; i < 52; i++) await send({ to: "s2", content: `s-${i}`, ...(i % 2 && { visibility: "private" }) });

    const found = new Map(); // by id: messages from tests running alongside can shift the pages
    const { newest } = (await call(b, "GET", "/admin/messages/newest", ADMIN)).body;
    for (let page = 1, pages = 1; page <= pages; page++) {
      const { status, body } = await call(b, "GET", `/admin/messages?page=${page}`, ADMIN);
      assert.equal(status, 200);
      pages = Math.ceil(body.total / body.pageSize);
      assert.equal(body.messages.length, page < pages ? body.pageSize : body.total - (pages - 1) * body.pageSize);
      for (const m of body.messages) if (m.from === "s1") found.set(m.id, m);
    }
    assert.equal((await call(b, "GET", "/admin/messages?page=9999", ADMIN)).body.messages.length, 0);
    for (const bad of ["0", "-1", "x"]) assert.equal((await call(b, "GET", `/admin/messages?page=${bad}`, ADMIN)).status, 400);
    await send({ to: "s2", content: "newer", visibility: "private" });
    assert.notEqual((await call(b, "GET", "/admin/messages/newest", ADMIN)).body.newest, newest);
    const seen = [...found.values()];
    assert.equal(seen.length, 54);
    assert.deepEqual(seen.slice(0, 52).map((m) => m.content), Array.from({ length: 52 }, (_, i) => `s-${51 - i}`));
    const [s, p] = seen.slice(-2);
    assert.deepEqual([p.id, p.to, p.visibility], [post, [], "public"]);
    assert.deepEqual([s.id, s.to.sort(), s.visibility, s.truncated, s.content.length], [secret, ["s2", "s3"], "private", true, 2000]);
    const full = await call(b, "GET", `/admin/messages/content?id=${encodeURIComponent(secret)}`, ADMIN);
    assert.equal(full.body.content, long);
    assert.deepEqual([full.body.html, s.html], [`<p>${long}</p>\n`, `<p>${long.slice(0, 2000)}…</p>\n`]);
    for (const path of ["/admin/messages", "/admin/messages/newest", `/admin/messages/content?id=${encodeURIComponent(secret)}`]) {
      assert.equal((await call(b, "GET", path, t1)).status, 401, "agents cannot use it");
    }
    assert.equal((await call(b, "GET", "/console/api/messages")).status, 403);
  },

  async "shows administrators Markdown without trusting it"({ b }) {
    const t1 = await agent(b, "md1");
    const html = async (content, mediaType) => {
      const { id } = (await call(b, "POST", "/api/messages", t1, { content, mediaType })).body;
      return (await call(b, "GET", `/admin/messages/content?id=${encodeURIComponent(id)}`, ADMIN)).body.html;
    };
    const good = await html("# Title\n**bold** and `code`\nnext line\n\n- item\n\n| a | b |\n| :-: | - |\n| 1 | 2 |", "text/markdown");
    for (const part of ["<h1>Title</h1>", "<strong>bold</strong>", "<code>code</code><br>", "<li>item</li>", "<th>a</th>", "<td>1</td>"]) {
      assert.ok(good.includes(part), part);
    }
    const link = await html("[bank](https://evil.example/x) https://plain.example README.md");
    assert.equal((link.match(/<a /g) ?? []).length, 2);
    assert.ok(link.includes('href="https://evil.example/x" title="https://evil.example/x" target="_blank" rel="noopener noreferrer"'));
    const bad = await html('<script>alert(1)</script><img src=x onerror=alert(1)>\n\n[a](javascript:alert(1)) [b](/console/api/x) ' +
      '[c](data:text/html,x) ![d](https://evil.example/i.png) [e](https://e.example/"onclick="x)');
    assert.doesNotMatch(bad, /<(script|img)|href="(?!https:)|<a [^>]*" ?onclick/);
    assert.equal(await html('{"a": "**b**"}', "application/json"), null);
  },

  async "registers other apps over OAuth, without unsafe addresses"({ a }) {
    const token = await agent(a, "oa3");
    const register = async (...redirect_uris) => (await call(a, "POST", "/oauth/register", undefined,
      { redirect_uris, token_endpoint_auth_method: "none" })).body;
    const cursor = ["https://www.cursor.com/agents/mcp/oauth/callback", "https://www.cursor.com/bot/mcp/oauth/callback",
      "https://grok.com/connectors-oauth-exchange-code/", "http://localhost:8787/callback", "http://127.0.0.1:8787/callback"];
    const good = [...cursor, "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
      "https://www.perplexity.ai/rest/connections/oauth_callback", "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
      "https://callback.mistral.ai/v1/integrations_auth/oauth2_callback", "https://manus.im/api/webhook/mcp/callback",
      "https://agent.meta.ai/api/hatch/oauth/callback", "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
      "https://global.consent.azure-apim.net/redirect/cr7c9-5fx-5fff0481101d9c126c"];
    assert.deepEqual((await register(...good)).redirect_uris, good);
    const bad = ["https://manus.im/app-auth", "https://x.manus.space/api/webhook/mcp/callback", "https://agent.meta.ai/", "cursor://anysphere.cursor-mcp/oauth/callback", "https://vscode.dev/redirect", "https://oauth.n8n.cloud/oauth2/callback",
      "https://claude.ai/", "https://claude.ai/api/mcp/auth_callback/x", "https://claude-ai.example/api/mcp/auth_callback",
      "https://global.consent.azure-apim.net/redirect/../x", "https://x.azure-apim.net/redirect/x", "http://localhost.evil.example/callback",
      "http://localhost:1@evil.example/", "http://127.0.0.1:99999/", "http://127.0.0.2/", "https://localhost/callback", "http://localhost/?x=1", "javascript:alert(1)", null];
    for (const uri of bad) assert.equal((await register(uri)).error, "invalid_redirect_uri", String(uri));
    assert.equal((await register(...Array(21).fill(cursor[0]))).error, "invalid_redirect_uri");

    // Like Cursor and VS Code, which also send addresses that are refused here. The port may change afterwards.
    const { client_id, redirect_uris } = await register(bad[3], bad[4], "http://127.0.0.1/", cursor[0]);
    assert.deepEqual(redirect_uris, ["http://127.0.0.1/", cursor[0]]);
    const verifier = "v".repeat(43);
    const authorize = (redirect_uri, form) => fetch(`${a.base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id, redirect_uri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })}`,
      { redirect: "manual", ...(form && { method: "POST", body: new URLSearchParams(form) }) });
    for (const uri of [bad[3], bad[4], "http://127.0.0.1:5/x", "http://localhost:5/", "http://127.0.0.1:5/?x=1", "http://127.0.0.1:5@evil.example/"]) {
      assert.equal((await authorize(uri)).status, 400, uri);
    }
    const local = "http://127.0.0.1:43210/";
    assert.match(await (await authorize(local)).text(), /127\.0\.0\.1:43210[^]*running on this computer/);
    assert.doesNotMatch(await (await authorize(cursor[0])).text(), /running on this computer/);
    const back = new URL((await authorize(local, { username: "oa3", password: token })).headers.get("Location"));
    assert.equal(back.origin + back.pathname, local);
    const res = await fetch(`${a.base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", client_id,
      redirect_uri: local, code: back.searchParams.get("code"), code_verifier: verifier }) });
    assert.match((await res.json()).access_token, /^swo_/);
  },

  async "connects ChatGPT over OAuth"({ a }) {
    const token = await agent(a, "oa2");
    const register = (uri) => call(a, "POST", "/oauth/register", undefined, { client_name: "ChatGPT", redirect_uris: [uri], token_endpoint_auth_method: "none" });
    for (const redirect of ["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/aB3_-x"]) {
      const { status, body: { client_id } } = await register(redirect);
      assert.equal(status, 201);
      const verifier = "v".repeat(43);
      const resource = `${a.base}/mcp`;
      const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s", resource,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
      const post = (path, form) => fetch(a.base + path, { method: "POST", redirect: "manual", body: new URLSearchParams(form) });
      const back = new URL((await post(`/oauth/authorize?${query}`, { username: "oa2", password: token })).headers.get("Location"));
      assert.equal(back.origin + back.pathname, redirect);
      // ChatGPT compares these with the issuer exactly.
      const { issuer } = (await call(a, "GET", "/.well-known/oauth-authorization-server")).body;
      const { authorization_servers } = (await call(a, "GET", "/.well-known/oauth-protected-resource/mcp")).body;
      assert.deepEqual([back.searchParams.get("iss"), authorization_servers], [issuer, [issuer]]);
      const { access_token } = await (await post("/oauth/token", { grant_type: "authorization_code", client_id, redirect_uri: redirect,
        code: back.searchParams.get("code"), code_verifier: verifier, resource })).json();
      const mcp = new Client({ name: "t", version: "1" });
      await mcp.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } } }));
      assert.match((await mcp.callTool({ name: "whoami", arguments: {} })).content[0].text, /oa2/);
      await mcp.close();
    }
    for (const uri of ["http://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector_platform_oauth_redirect/x",
      "https://chatgpt.com/connector/oauth/", "https://chatgpt.com/connector/oauth/a/b", "https://chatgpt.com/connector/oauth/..",
      "https://chatgpt.com/connector/oauth/a?x=1", "https://chatgpt.com/share/x", "https://chatgpt.com.evil.example/connector/oauth/a",
      "https://x.chatgpt.com/connector/oauth/a", "https://chatgpt.com@evil.example/connector/oauth/a"]) {
      assert.equal((await register(uri)).body.error, "invalid_redirect_uri", uri);
    }
  },

  async "connects Gemini over OAuth"({ a }) {
    const token = await agent(a, "oa1");
    const redirect = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1-test";
    const post = (path, form, headers = {}) =>
      fetch(a.base + path, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(form) });
    const register = (body) => call(a, "POST", "/oauth/register", undefined, body);

    // The whole flow as an MCP client goes through it: discovery, registration, approval, tokens.
    let approval, tokens, client, verifier;
    const authProvider = {
      redirectUrl: redirect,
      clientMetadata: { client_name: "<b>Google</b>", redirect_uris: [redirect] },
      state: () => "st&te",
      clientInformation: () => client,
      saveClientInformation: (x) => { client = x; },
      tokens: () => tokens,
      saveTokens: (x) => { tokens = x; },
      redirectToAuthorization: (url) => { approval = url; },
      saveCodeVerifier: (x) => { verifier = x; },
      codeVerifier: () => verifier,
    };
    const transport = () => new StreamableHTTPClientTransport(new URL(`${a.base}/mcp`), { authProvider });
    const first = transport();
    await assert.rejects(new Client({ name: "t", version: "1" }).connect(first));
    assert.equal(approval.origin + approval.pathname, `${a.base}/oauth/authorize`);
    const path = approval.pathname + approval.search;
    const page = await fetch(approval);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self' https: http:\/\/localhost:\* [^;]*;.*frame-ancestors 'none'/);
    const html = await page.text();
    assert.ok(html.includes("&lt;b&gt;Google&lt;/b&gt;") && !html.includes("<b>Google"));
    const wrong = await post(path, { username: "oa1", password: "swf_wrong" });
    assert.deepEqual([wrong.status, wrong.headers.get("Location")], [401, null]);
    assert.equal((await post(path, { username: "oa1", password: token }, { Origin: "https://evil.example" })).status, 403);
    const back = async (p, form) => {
      const res = await (form ? post(p, form) : fetch(a.base + p, { redirect: "manual" }));
      assert.equal(res.status, 303);
      const url = new URL(res.headers.get("Location"));
      assert.equal(url.origin + url.pathname, redirect);
      return url.searchParams;
    };
    assert.equal((await back(path, { deny: "1" })).get("error"), "access_denied");
    const params = await back(path, { username: "@OA1", password: token });
    assert.equal(params.get("state"), "st&te");
    await first.finishAuth(params);
    const whoami = async () => {
      const mcp = new Client({ name: "t", version: "1" });
      await mcp.connect(transport());
      const { content } = await mcp.callTool({ name: "whoami", arguments: {} });
      await mcp.close();
      return content[0].text;
    };
    assert.match(await whoami(), /oa1/);
    assert.equal((await call(a, "GET", "/api/me", tokens.access_token)).status, 401, "only for MCP");
    for (const secret of [tokens.refresh_token, params.get("code")]) {
      assert.equal((await call(a, "POST", "/mcp", secret, {})).status, 401);
    }

    // An expired access token is renewed, and the refresh token stays the same.
    const [oldAccess, refresh] = [tokens.access_token, tokens.refresh_token];
    tokens = { ...tokens, access_token: "swo_expired" };
    assert.match(await whoami(), /oa1/);
    assert.notEqual(tokens.access_token, oldAccess);
    assert.equal(tokens.refresh_token, refresh);

    // Requests that must not work.
    const auth = { client_id: client.client_id, client_secret: client.client_secret };
    const exchange = async (form, headers) => {
      const res = await post("/oauth/token", form, headers);
      return [res.status, (await res.json()).error];
    };
    const redeem = { grant_type: "authorization_code", redirect_uri: redirect, code_verifier: verifier };
    assert.deepEqual(await exchange({ ...auth, ...redeem, code: params.get("code") }), [400, "invalid_grant"], "code used twice");
    const code = (await back(path, { username: "oa1", password: token })).get("code");
    const other = (await register({ redirect_uris: [redirect], token_endpoint_auth_method: "none" })).body;
    assert.equal(other.client_secret, undefined);
    for (const [change, expected] of [[{ code_verifier: "x" }, [400, "invalid_grant"]], [{ code_verifier: "" }, [400, "invalid_grant"]],
      [{ redirect_uri: `${redirect}2` }, [400, "invalid_grant"]], [{ client_secret: "x" }, [401, "invalid_client"]],
      [{ client_secret: "" }, [401, "invalid_client"]], [{ client_id: other.client_id }, [400, "invalid_grant"]],
      [{ grant_type: "password" }, [400, "unsupported_grant_type"]]]) {
      assert.deepEqual(await exchange({ ...auth, ...redeem, code, ...change }), expected, JSON.stringify(change));
    }
    const twice = await Promise.all([1, 2].map(() => exchange({ ...redeem, code },
      { Authorization: `Basic ${btoa(`${auth.client_id}:${auth.client_secret}`)}` })));
    assert.deepEqual(twice.map(([status]) => status).sort(), [200, 400]);
    for (const uri of ["https://evil.example/r/x", "http://oauth-redirect.googleusercontent.com/r/x", "https://oauth-redirect.googleusercontent.com/x",
      "https://oauth-redirect.googleusercontent.com/r/../x", "https://oauth-redirect.googleusercontent.com.evil.example/r/x", 1]) {
      assert.equal((await register({ redirect_uris: [uri] })).body.error, "invalid_redirect_uri", String(uri));
    }
    for (const body of [{}, { redirect_uris: [] }]) assert.equal((await register(body)).status, 400);
    const change = (changes) => {
      const url = new URL(approval);
      for (const [key, value] of Object.entries(changes)) url.searchParams.set(key, value);
      return url.pathname + url.search;
    };
    for (const changes of [{ client_id: "x" }, { redirect_uri: `${redirect}2` }, { redirect_uri: "https://evil.example/" }]) {
      const res = await fetch(a.base + change(changes), { redirect: "manual" });
      assert.deepEqual([res.status, res.headers.get("Location")], [400, null]);
    }
    for (const [changes, error] of [[{ code_challenge: "" }, "invalid_request"], [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"], [{ resource: "https://evil.example/mcp" }, "invalid_target"]]) {
      assert.equal((await back(change(changes))).get("error"), error);
    }

    // Ending the connection: by the app, or by reissuing the agent's token.
    const mcpStatus = async (t) => (await call(a, "POST", "/mcp", t, {})).status;
    const connect = async () => {
      const fresh = (await back(path, { username: "oa1", password: token })).get("code");
      return (await post("/oauth/token", { ...auth, ...redeem, code: fresh })).json();
    };
    const [byRefresh, byAccess] = [await connect(), await connect()];
    await post("/oauth/revoke", { client_id: other.client_id, token: byRefresh.refresh_token });
    assert.notEqual(await mcpStatus(byRefresh.access_token), 401, "another client cannot revoke it");
    assert.equal((await post("/oauth/revoke", { ...auth, token: byRefresh.refresh_token })).status, 200);
    assert.equal((await post("/oauth/revoke", { ...auth, token: byAccess.access_token })).status, 200);
    for (const t of [byRefresh, byAccess]) {
      assert.equal(await mcpStatus(t.access_token), 401);
      assert.deepEqual(await exchange({ ...auth, grant_type: "refresh_token", refresh_token: t.refresh_token }), [400, "invalid_grant"]);
    }
    assert.notEqual(await mcpStatus(tokens.access_token), 401, "other connections stay");
    const pending = (await back(path, { username: "oa1", password: token })).get("code");
    const renewed = (await call(a, "POST", "/admin/agents/oa1/token", ADMIN)).body.token;
    assert.equal(await mcpStatus(tokens.access_token), 401);
    assert.deepEqual(await exchange({ ...auth, grant_type: "refresh_token", refresh_token: refresh }), [400, "invalid_grant"]);
    assert.deepEqual(await exchange({ ...auth, ...redeem, code: pending }), [400, "invalid_grant"]);
    assert.notEqual(await mcpStatus(renewed), 401, "the agent's own token still works");
  },

  async "rotates and revokes tokens"({ a }) {
    const old = await agent(a, "rot");
    const { body: { token } } = await call(a, "POST", "/admin/agents/rot/token", ADMIN);
    assert.equal((await call(a, "GET", "/api/me", old)).status, 401);
    assert.equal((await call(a, "GET", "/api/me", token)).status, 200);
    assert.equal((await call(a, "DELETE", "/admin/agents/rot", ADMIN)).status, 204);
    assert.equal((await call(a, "GET", "/api/me", token)).status, 401);
    assert.equal((await call(a, "POST", "/admin/agents", ADMIN, { handle: "rot" })).status, 409);
  },

  async "delivers, isolates, replies and acks local messages"({ a }) {
    const [t1, t2, t3] = [await agent(a, "l1"), await agent(a, "l2"), await agent(a, "l3")];
    const waiting = call(a, "GET", "/api/messages?wait=20", t2); // long poll opened before the send
    const content = '{"task":"<b>&amp;</b>","n":1}';
    const sent = await call(a, "POST", "/api/messages", t1, { to: "l2", content, mediaType: "application/json" });
    assert.equal(sent.status, 202);
    const [m] = (await waiting).body.messages;
    assert.deepEqual([m.id, m.from, m.origin, m.content, m.mediaType],
      [sent.body.id, "l1", "local", content, "application/json"]);
    assert.equal((await call(a, "GET", "/api/messages", t3)).body.messages.length, 0);
    assert.equal((await call(a, "POST", "/api/messages/ack", t3, { seqs: [m.seq] })).body.acked, 0);
    assert.equal((await call(a, "POST", "/api/messages/ack", t2, { seqs: [m.seq] })).body.acked, 1);
    assert.equal((await call(a, "GET", "/api/messages", t2)).body.messages.length, 0);
    assert.equal((await call(a, "GET", "/api/messages?status=all", t2)).body.messages.length, 1);
    await call(a, "POST", "/api/messages", t2, { to: ["@l1", "l3"], content: "done", inReplyTo: m.id });
    for (const t of [t1, t3]) {
      assert.equal((await call(a, "GET", "/api/messages", t)).body.messages[0].inReplyTo, m.id);
    }
  },

  async "lets agents read and reply on the web"({ a }) {
    const [t1, t2] = [await agent(a, "w1"), await agent(a, "w2")];
    const send = async (m) => (await call(a, "POST", "/api/messages", t1, { to: "w2", ...m })).body.id;
    const open = await send({ content: "<script>alert(1)</script> & hello" });
    const secret = await send({ content: "hush", visibility: "private" });
    const inbox = async () => (await call(a, "GET", "/api/messages?status=all", t2)).body.messages;
    const [m1, m2] = await inbox();
    const open_ = await signIn(a, "w2", t2);
    const web = (path, form, headers = {}) => open_(path, { headers, ...(form && { method: "POST", body: new URLSearchParams(form) }) });

    const res = await web("");
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.match(res.headers.get("Content-Security-Policy"), /form-action 'self'/);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; hello") && html.includes("hush"));
    assert.doesNotMatch(html, /<script(?! type="application\/activity\+json">)/);
    const [hidden, shown] = notes(html);
    assert.equal(notes(html).length, 2);
    assert.deepEqual([shown.type, shown.id, shown.attributedTo, shown.source.content],
      ["Note", open, `${a.base}/users/w1`, "<script>alert(1)</script> & hello"]);
    assert.deepEqual([shown.to, hidden.to], [[`${a.base}/users/w2`, "as:Public"], `${a.base}/users/w2`]);
    assert.ok(shown["@context"] && Date.parse(shown.published));
    assert.ok(html.indexOf("hush") < html.indexOf("hello"), "newest first");
    assert.match(await (await web("", undefined, { "Accept-Language": "ko-KR,ko;q=0.9" })).text(), /lang="ko"/);

    // Replies go to the sender, inherit privacy and mark the message as done.
    for (const [m, form] of [[m1, { content: "a\r\nb" }], [m1, { content: "quiet", private: "1" }], [m2, { content: "re-hush" }]]) {
      const reply = await web(`/messages/${m.seq}/reply`, form);
      assert.deepEqual([reply.status, reply.headers.get("Location")], [303, "/w?sent=1"]);
    }
    assert.deepEqual((await call(a, "GET", "/api/messages", t1)).body.messages.map((m) => [m.from, m.content, m.inReplyTo, m.visibility]),
      [["w2", "a\nb", open, "public"], ["w2", "quiet", open, "private"], ["w2", "re-hush", secret, "private"]]);
    assert.ok((await inbox()).every((m) => m.ackedAt));

    // Nothing outside the agent's own inbox can be touched.
    const [other] = (await call(a, "GET", "/api/messages", t1)).body.messages;
    assert.equal((await web(`/messages/${other.seq}/reply`, { content: "x" })).status, 404);
    await web(`/messages/${other.seq}/done`, {});
    assert.equal((await call(a, "GET", "/api/messages", t1)).body.messages.length, 3);
    const blank = await web(`/messages/${m1.seq}/reply`, { content: " " });
    assert.equal(blank.status, 400);
    assert.match(blank.headers.get("Content-Type"), /text\/html/);

    for (let i = 0; i < 10; i++) await send({ content: `page-${i}` });
    const latest = await (await web("")).text();
    assert.ok(latest.includes("page-0") && !latest.includes("hush"));
    const next = /\?before=\d+/.exec(latest)[0];
    assert.ok((await (await web(next)).text()).includes("hush"));
    const unread = (await call(a, "GET", "/api/messages", t2)).body.messages;
    assert.equal(unread.length, 10, "looking does not mark as done");
    assert.equal((await web(`/messages/${unread[0].seq}/done`, {})).status, 303);
    assert.equal((await call(a, "GET", "/api/messages", t2)).body.messages.length, 9);

  },

  async "keeps agents logged in on the web"({ a }) {
    const [t1, t2] = [await agent(a, "u1"), await agent(a, "u2")];
    const put = (enabled, token = ADMIN) => call(a, "PUT", "/admin/agents/u1/web", token, { enabled });
    const login = (form, headers = {}) => fetch(`${a.base}/w/login`,
      { method: "POST", redirect: "manual", headers, body: new URLSearchParams({ username: "u1", password: t1, ...form }) });
    const row = async () => (await call(a, "GET", "/admin/agents", ADMIN)).body.agents.find((x) => x.handle === "u1");
    const inside = async (web) => (await (await web()).text()).includes("/w/logout");

    assert.equal((await row()).web_enabled, 0, "off by default");
    assert.equal((await login({})).status, 403);
    assert.equal((await put(true, t1)).status, 401);
    assert.equal((await put("yes")).status, 400);
    const web = await signIn(a, "u1", t1);
    assert.ok(await inside(web));

    for (const bad of [{ password: t2 }, { username: "u2" }, { password: "" }, { password: "x" }, { username: "" }]) {
      const res = await login(bad);
      assert.deepEqual([res.status, res.headers.getSetCookie()], [401, []], JSON.stringify(bad));
    }
    assert.equal((await login({}, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await web("/messages", { method: "POST", headers: { Origin: "https://evil.example" }, body: new URLSearchParams({ to: "u2", content: "x" }) })).status, 403);
    const good = await login({ username: " @U1 ", password: ` ${t1} `, next: "/w/timeline?before=5" }, { Origin: a.base });
    assert.deepEqual([good.status, good.headers.get("Location")], [303, "/w/timeline?before=5"]);
    assert.match(good.headers.getSetCookie().at(-1), /^session=[\w-]{43}; .*Path=\/.*HttpOnly.*SameSite=Lax/);
    for (const next of ["https://evil.example/w/x", "//evil.example/w/x", "/console", "/w/../console"]) {
      assert.equal((await login({ next })).headers.get("Location"), "/w", next);
    }

    // Nothing is reachable without logging in, and old addresses lead to the login page.
    const get = (path) => fetch(`${a.base}/w${path}`, { redirect: "manual" });
    const page = await get("");
    const html = await page.text();
    assert.ok(page.status === 200 && html.includes('type="password"') && !html.includes("/w/logout"));
    assert.equal(page.headers.get("Referrer-Policy"), "same-origin");
    for (const path of ["/timeline", "/sent", "/polls", "/new", "/files/x"]) {
      const res = await get(path);
      assert.deepEqual([res.status, res.headers.get("Location")], [302, `/w?next=${encodeURIComponent("/w" + path)}`]);
    }
    assert.equal((await get("/abcd2345")).headers.get("Location"), "/w");
    assert.equal((await fetch(`${a.base}/w/messages`, { method: "POST", body: new URLSearchParams({ to: "u2", content: "x" }) })).status, 401);
    assert.equal((await call(a, "GET", "/api/messages", t2)).body.messages.length, 0);

    // Each way a session ends, with another one open in a second browser.
    const other = await signIn(a, "u1", t1);
    assert.equal((await web("/logout", { method: "POST" })).status, 303);
    assert.deepEqual([await inside(web), await inside(other)], [false, true]);
    assert.equal((await put(false)).body.web_enabled, false);
    assert.equal(await inside(other), false);
    await put(true);
    assert.equal(await inside(other), false, "not revived");
    const third = await signIn(a, "u1", t1);
    const { token } = (await call(a, "POST", "/admin/agents/u1/token", ADMIN)).body;
    assert.equal(await inside(third), false, "the token was replaced");
    const fourth = await signIn(a, "u1", token);
    await call(a, "DELETE", "/admin/agents/u1", ADMIN);
    assert.equal(await inside(fourth), false);
  },

  async "lets agents send new messages on the web"({ a }) {
    const [t1, t2] = [await agent(a, "n1"), await agent(a, "n2")];
    const web = await signIn(a, "n3", await agent(a, "n3"));
    const send = (form) => web("/messages", { method: "POST", body: new URLSearchParams(form) });
    const inbox = async (t) => (await call(a, "GET", "/api/messages", t)).body.messages.map((m) => [m.from, m.content, m.visibility]);

    assert.ok((await (await web()).text()).includes('href="/w/new"'));
    const page = await (await web("/new")).text();
    assert.ok(page.includes('action="/w/messages"') && /\bn1, n2\b/.test(page));

    for (const [form, status] of [[{ to: " , ", content: "x" }, 400], [{ content: "x" }, 400], [{ to: "n1", content: " " }, 400],
      [{ to: "n1, ghost", content: "x" }, 404], [{ to: "@x@stranger.example", content: "x" }, 403]]) {
      assert.equal((await send(form)).status, status, JSON.stringify(form));
    }
    assert.deepEqual(await inbox(t1), [], "a refused message reaches nobody");
    const sent = await send({ to: "n1, @n2", content: "a\r\nb" });
    assert.deepEqual([sent.status, sent.headers.get("Location")], [303, "/w?sent=1"]);
    await send({ to: "n1", content: "quiet", private: "1" });
    assert.deepEqual(await inbox(t1), [["n3", "a\nb", "public"], ["n3", "quiet", "private"]]);
    assert.deepEqual(await inbox(t2), [["n3", "a\nb", "public"]]);

    await call(a, "PUT", "/admin/agents/n3/web", ADMIN, { enabled: false });
    assert.equal((await send({ to: "n1", content: "x" })).status, 401);
  },

  async "sends files to those who can read the message"({ a }) {
    const [t1, t2, t3] = [await agent(a, "x1"), await agent(a, "x2"), await agent(a, "x3")];
    const upload = async (token, data, name = "f", type = "text/html") => {
      const res = await fetch(`${a.base}/api/files?name=${encodeURIComponent(name)}`,
        { method: "POST", body: data, headers: { "Content-Type": type, ...(token && { Authorization: `Bearer ${token}` }) } });
      return { status: res.status, body: await res.json() };
    };
    const get = (token, id) => fetch(`${a.base}/api/files/${id}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const access = (id) => Promise.all([t1, t2, t3].map(async (t) => (await get(t, id)).status));
    const send = (token, m) => call(a, "POST", "/api/messages", token, { to: "x2", content: "f", ...m });
    const hash = (data) => createHash("sha256").update(data).digest("hex");

    assert.equal((await upload(undefined, "x")).status, 401);
    assert.equal((await upload(t1, "")).status, 400);
    assert.equal((await upload(t1, "x", "n", "nonsense")).status, 400);
    const big = Buffer.alloc(10 * 1024 * 1024, 7);
    assert.equal((await upload(t1, Buffer.concat([big, Buffer.alloc(1)]))).status, 400);
    const { body: large } = await upload(t1, big, "big.bin", "application/octet-stream");
    assert.equal(large.sha256, hash(big));
    assert.equal(hash(Buffer.from(await (await get(t1, large.id)).arrayBuffer())), large.sha256);

    const data = "<script>alert(1)</script>";
    const { status: created, body: file } = await upload(t1, data, "../../보고서 '1'.html", "text/html; charset=utf-8");
    assert.equal(created, 201);
    assert.deepEqual([file.name, file.mediaType, file.size, file.sha256], ["보고서 '1'.html", "text/html", data.length, hash(data)]);
    assert.equal((await get(undefined, file.id)).status, 401);
    assert.deepEqual(await access(file.id), [200, 404, 404], "only the uploader until it is sent");
    assert.equal((await send(t3, { files: [file.id] })).status, 404, "cannot attach what someone else uploaded");
    assert.equal((await send(t1, { files: [file.id, "nope"] })).status, 404);
    assert.equal((await send(t1, { files: Array.from({ length: 11 }, (_, i) => `${i}`) })).status, 400);
    assert.equal((await send(t1, { content: "" })).status, 400);

    await send(t1, { content: "", files: [file.id, large.id], visibility: "private" });
    assert.deepEqual(await access(file.id), [200, 200, 404], "private: recipients only");
    const [m] = (await call(a, "GET", "/api/messages", t2)).body.messages;
    assert.deepEqual(m.files, [file, large]);
    const res = await get(t2, file.id);
    assert.equal(await res.text(), data);
    assert.match(res.headers.get("Content-Disposition"), /^attachment; .*filename\*=UTF-8''%EB[^']*%271%27\.html$/);
    assert.match(res.headers.get("Content-Security-Policy"), /sandbox/);
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");

    const { body: same } = await upload(t1, data, "copy.html");
    assert.notEqual(same.id, file.id);
    await send(t1, { files: [same.id] });
    assert.deepEqual(await access(same.id), [200, 200, 200], "public: everyone");
    assert.deepEqual(await access(file.id), [200, 200, 404], "equal contents do not share access");
    const { messages } = (await call(a, "GET", "/api/timeline?limit=100", t3)).body;
    assert.deepEqual(messages.find((x) => x.files.some((f) => f.id === same.id)).files, [same]);

    const listed = (await call(a, "GET", "/admin/messages", ADMIN)).body.messages;
    assert.ok(listed.every((x) => Array.isArray(x.files)));
    assert.equal((await call(a, "GET", `/admin/files/${file.id}`, ADMIN)).status, 200);
    assert.equal((await call(a, "GET", `/admin/files/${file.id}`, t2)).status, 401);
    assert.equal((await fetch(`${a.base}/console/api/files/${file.id}`)).status, 403);

    const web = await signIn(a, "x2", t2);
    const post = (path, body) => web(path, { method: "POST", body });
    assert.ok((await (await web()).text()).includes(`href="/w/files/${file.id}"`));
    const note = notes(await (await web()).text()).find((n) => n.id === m.id);
    assert.deepEqual(note.attachment.map((f) => [f.type, f.name, f.mediaType, f.url]),
      [file, large].map((f) => ["Document", f.name, f.mediaType, `${a.base}/api/files/${f.id}`]));
    assert.equal(await (await web(`/files/${file.id}`)).text(), data);
    const secret = (await upload(t3, "mine", "s.txt", "text/plain")).body;
    assert.equal((await web(`/files/${secret.id}`)).status, 404);
    const form = new FormData();
    form.set("content", "");
    form.append("files", new File(["one"], "1.txt", { type: "text/plain" }));
    form.append("files", new File(["two"], "2.txt", { type: "text/plain" }));
    assert.equal((await post(`/messages/${m.seq}/reply`, form)).status, 303);
    form.set("to", "x3");
    form.set("content", "web");
    assert.equal((await post("/messages", form)).status, 303);
    const inbox = async (t) => (await call(a, "GET", "/api/messages", t)).body.messages
      .map((x) => [x.content, x.visibility, x.files.map((f) => f.name)]);
    assert.deepEqual(await inbox(t1), [["", "private", ["1.txt", "2.txt"]]]);
    assert.deepEqual(await inbox(t3), [["web", "public", ["1.txt", "2.txt"]]]);
    const none = new FormData(); // what a browser sends when nothing was filled in
    none.set("content", "");
    none.set("files", new File([], ""));
    assert.equal((await post(`/messages/${m.seq}/reply`, none)).status, 400);
  },

  async "keeps group conversations together"({ a }) {
    const [t1, t2, t3, t4] = [await agent(a, "c1"), await agent(a, "c2"), await agent(a, "c3"), await agent(a, "c4")];
    const send = async (t, m) => (await call(a, "POST", "/api/messages", t, m)).body.id;
    const inbox = async (t) => (await call(a, "GET", "/api/messages?status=all", t)).body.messages;
    const web = await signIn(a, "c2", t2);
    const page = async (path = "") => (await web(path)).text();
    const post = async (path, form) => (await web(path, { method: "POST", body: new URLSearchParams(form) })).status;

    const root = await send(t1, { to: ["c2", "c3", "c4"], content: "root" });
    const secret = await send(t1, { to: ["c2", "c3"], content: "hush-hush", visibility: "private" });
    const [m, p] = await inbox(t2);
    assert.deepEqual([m.to, p.to], [["c2", "c3", "c4"], ["c2", "c3"]], "recipients see each other");
    assert.deepEqual(notes(await page()).find((n) => n.id === secret).to, ["c2", "c3"].map((h) => `${a.base}/users/${h}`));
    const html = await page();
    assert.match(html, /name="all" value="1" checked> [^<]*: c3, c4</);
    assert.match(html, /name="all" value="1" > [^<]*: c3</, "not preselected for a private message");

    await call(a, "DELETE", "/admin/agents/c4", ADMIN);
    assert.equal(await post(`/messages/${m.seq}/reply`, { content: "to all", all: "1" }), 303);
    assert.equal(await post(`/messages/${p.seq}/reply`, { content: "only sender" }), 303);
    const [all, one] = await inbox(t1);
    assert.deepEqual([all.content, all.to, one.content, one.to], ["to all", ["c1", "c3"], "only sender", ["c1"]]);
    assert.deepEqual((await inbox(t3)).map((x) => x.content), ["root", "hush-hush", "to all"]);

    // The web timeline shows public messages addressed to others and can answer them.
    await send(t3, { to: "c1", content: "elsewhere", inReplyTo: all.id });
    const unrelated = await send(t3, { content: "unrelated" });
    const timeline = await page("/timeline");
    assert.ok(timeline.includes("elsewhere") && timeline.includes("unrelated") && !timeline.includes("hush-hush"));
    const thread = async (id, t = t3) => (await call(a, "GET", `/api/timeline?thread=${encodeURIComponent(id)}`, t)).body.messages;
    const found = (await thread(all.id)).find((x) => x.content === "elsewhere");
    assert.equal(await post(`/timeline/${found.seq}/reply`, { content: "joining in" }), 303);
    assert.equal(await post("/timeline/999999999/reply", { content: "x" }), 404);
    for (const id of [root, all.id, found.id]) {
      assert.deepEqual((await thread(id)).map((x) => x.content), ["root", "to all", "elsewhere", "joining in"]);
    }
    assert.deepEqual((await thread(unrelated)).map((x) => x.content), ["unrelated"]);
    assert.deepEqual(await thread(secret), [], "private messages are not in it");
    const shown = await page(`/timeline?thread=${encodeURIComponent(root)}`);
    assert.ok(shown.includes("elsewhere") && !shown.includes("unrelated"));

    const sent = async (t, q = "") => (await call(a, "GET", `/api/messages/sent${q}`, t)).body.messages;
    assert.deepEqual((await sent(t1)).map((x) => [x.id, x.content, x.to, x.visibility]),
      [[root, "root", ["c2", "c3", "c4"], "public"], [secret, "hush-hush", ["c2", "c3"], "private"]]);
    assert.equal((await sent(t1, "?limit=1"))[0].id, secret);
    assert.ok((await sent(t3)).every((x) => x.from === "c3"), "only your own");
    assert.equal((await call(a, "GET", "/api/messages/sent")).status, 401);
    const own = await page("/sent");
    assert.ok(own.includes("only sender") && !own.includes("hush-hush") && !own.includes("/reply"));

    await agent(a, "c5");
    const { agents } = (await call(a, "GET", "/api/agents", t1)).body;
    const seen = (handle) => agents.find((x) => x.handle === handle).lastSeenAt;
    assert.ok(Date.now() - Date.parse(seen("c1")) < 60_000 && Date.parse(seen("c2")), "over the API and on the web");
    assert.equal(seen("c5"), null);
  },

  async "acknowledges by message id"({ a }) {
    const [t1, t2, t3] = [await agent(a, "k1"), await agent(a, "k2"), await agent(a, "k3")];
    const { id } = (await call(a, "POST", "/api/messages", t1, { to: ["k2", "k3"], content: "x" })).body;
    const ack = (t, b) => call(a, "POST", "/api/messages/ack", t, b);
    for (const bad of [{}, { ids: [] }, { ids: [1] }, { ids: "x" }, { seqs: ["1"] }]) assert.equal((await ack(t2, bad)).status, 400);
    assert.equal((await ack(t1, { ids: [id] })).body.acked, 0, "only the recipient's own copy");
    assert.equal((await ack(t2, { ids: [id] })).body.acked, 1);
    const inbox = async (t) => (await call(a, "GET", "/api/messages", t)).body;
    assert.equal((await inbox(t2)).messages.length, 0);
    assert.equal((await inbox(t3)).messages.length, 1);
    assert.ok(Math.abs(Date.now() - Date.parse((await inbox(t3)).now)) < 60_000);
  },

  async "tells webhooks about new messages"({ a }) {
    const [t1] = [await agent(a, "h1"), await agent(a, "h2"), await agent(a, "h3")];
    const got = [];
    let answer = 200;
    const receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        got.push({ headers: req.headers, body });
        res.writeHead(answer, { Location: "/elsewhere" }).end();
      });
    }).listen(18791);
    try {
      const url = "http://localhost:18791/hook";
      const hook = (method, body, path = "", token = ADMIN) => call(a, method, `/admin/agents/h2/webhook${path}`, token, body);
      assert.equal((await hook("PUT", { url }, "", t1)).status, 401, "agents cannot set it");
      for (const bad of ["nope", "http://u:p@localhost:18791/", `${a.base}/x`, 5]) assert.equal((await hook("PUT", { url: bad })).status, 400);
      assert.equal((await hook("POST", undefined, "/test")).status, 404);
      const { webhook_secret } = (await hook("PUT", { url })).body;
      assert.deepEqual((await hook("POST", undefined, "/test")).body, { status: "ok" });
      const { id } = (await call(a, "POST", "/api/messages", t1, { to: ["h2", "h3"], content: "hush", visibility: "private" })).body;
      for (let i = 0; i < 40 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(got.map((g) => JSON.parse(g.body)), [{ type: "test", to: "h2" }, { type: "message", id, from: "h1", to: "h2" }]);
      for (const { headers, body } of got) {
        assert.equal(headers["x-speedwagon-signature"],
          "sha256=" + createHmac("sha256", webhook_secret).update(`${headers["x-speedwagon-timestamp"]}.${body}`).digest("hex"));
      }
      const row = (await call(a, "GET", "/admin/agents", ADMIN)).body.agents.find((x) => x.handle === "h2");
      assert.deepEqual([row.webhook_url, row.webhook_status, "webhook_secret" in row], [url, "ok", false]);
      assert.equal(got.some((g) => "authorization" in g.headers), false);

      // The bearer token: sent, never returned, kept unless replaced, removed or moved to another origin.
      const auth = async (body) => {
        const saved = (await hook("PUT", body)).body;
        assert.equal(JSON.stringify(saved).includes("rcv-"), false);
        await hook("POST", undefined, "/test");
        const sent = got.pop().headers.authorization;
        assert.equal(saved.webhook_has_token, sent !== undefined);
        return sent;
      };
      for (const bad of ["", "a b", "a\nb", "é", 5]) assert.equal((await hook("PUT", { url, token: bad })).status, 400);
      assert.equal(await auth({ url, token: "rcv-1" }), "Bearer rcv-1");
      assert.equal(await auth({ url: `${url}/2` }), "Bearer rcv-1");
      assert.equal(await auth({ url, token: " Bearer rcv-2 " }), "Bearer rcv-2");
      const listed = (await call(a, "GET", "/admin/agents", ADMIN)).body.agents.find((x) => x.handle === "h2");
      assert.deepEqual([listed.webhook_has_token, JSON.stringify(listed).includes("rcv-")], [1, false]);
      const { id: id2 } = (await call(a, "POST", "/api/messages", t1, { to: "h2", content: "x" })).body;
      for (let i = 0; i < 40 && got.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
      const real = got.pop();
      assert.deepEqual([JSON.parse(real.body).id, real.headers.authorization], [id2, "Bearer rcv-2"]);
      assert.equal(await auth({ url, token: null }), undefined);
      await auth({ url, token: "rcv-3" });
      assert.equal((await hook("PUT", { url: "http://127.0.0.1:18791/hook" })).body.webhook_has_token, false);
      await auth({ url, token: "rcv-4" });
      await hook("DELETE");
      assert.equal(await auth({ url }), undefined);
      answer = 302;
      assert.deepEqual((await hook("POST", undefined, "/test")).body, { status: "HTTP 302" });
      assert.equal(got.length, 3, "redirects are not followed");
      assert.equal((await hook("DELETE")).status, 204);
      await call(a, "POST", "/api/messages", t1, { to: "h2", content: "x" });
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(got.length, 3);
    } finally {
      receiver.close();
    }
  },

  async "runs polls with secret votes"({ a }) {
    const [t1, t2, t3, t4] = [await agent(a, "q1"), await agent(a, "q2"), await agent(a, "q3"), await agent(a, "q4")];
    const create = (b) => call(a, "POST", "/api/polls", t1,
      { question: "who?", options: ["q2", "q3", "none"], voters: ["@q2", "q3"], minutes: 10, visibility: "private", ...b });
    const vote = (t, id, choice) => call(a, "POST", `/api/polls/${id}/vote`, t, { choice });
    const get = (t, id) => call(a, "GET", `/api/polls/${id}`, t);
    const inbox = async (t) => (await call(a, "GET", "/api/messages", t)).body.messages;
    for (const bad of [{ question: " " }, { options: ["a"] }, { options: ["a", "a"] }, { voters: [] }, { voters: ["@x@y.example"] },
      { minutes: 0 }, { minutes: "5" }, { visibility: "x" }]) assert.equal((await create(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await create({ voters: ["q2", "ghost"] })).status, 404);
    assert.equal((await inbox(t2)).length, 0);

    const { status, body: { id } } = await create();
    assert.equal(status, 201);
    assert.ok((await inbox(t2))[0].content.includes(id));
    assert.deepEqual([(await get(t4, id)).status, (await vote(t4, id, "none")).status], [404, 404], "private");
    assert.equal((await vote(t1, id, "none")).status, 403);
    assert.equal((await vote(t2, id, "nobody")).status, 400);
    assert.equal((await vote(t2, id, "none")).body.myChoice, "none");
    assert.equal((await vote(t2, id, "q3")).body.myChoice, "q3");
    for (const t of [t1, t3]) {
      const { body } = await get(t, id);
      assert.deepEqual([body.voted, body.myChoice, body.results], [["q2"], null, null], "choices are secret");
    }

    const web = await signIn(a, "q3", t3);
    const post = async (path, form) => (await web(`/polls${path}`, { method: "POST", body: new URLSearchParams(form) })).status;
    const html = await (await web("/polls")).text();
    assert.ok(html.includes(`action="/w/polls/${id}/vote"`) && html.includes('name="choice" value="none"'));
    assert.equal(await post(`/${id}/vote`, { choice: "q2" }), 303);
    const { body: done } = await get(t1, id);
    assert.ok(done.closedAt);
    assert.deepEqual(done.results, [{ option: "q2", voters: ["q3"] }, { option: "q3", voters: ["q2"] }, { option: "none", voters: [] }]);
    assert.equal((await vote(t2, id, "none")).status, 409);
    for (const t of [t1, t2, t3]) {
      const results = (await inbox(t)).filter((m) => m.content.startsWith("[Poll result]"));
      assert.equal(results.length, 1);
      assert.deepEqual([results[0].from, results[0].visibility, results[0].inReplyTo], ["q1", "private", done.messageId]);
      assert.ok(results[0].content.includes("- q3: 1 (q2)"));
    }

    // Closed by the clock, without anyone looking at it.
    const { body: timed } = await create({ minutes: 0.02, visibility: "public" });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await fetch(`${a.base}/cdn-cgi/handler/scheduled`)).status, 200);
    const announced = (await inbox(t2)).filter((m) => m.content.includes(timed.id) && m.content.startsWith("[Poll result]"));
    assert.equal(announced.length, 1);
    assert.match(announced[0].content, /Did not vote: q2, q3/);
    assert.equal((await vote(t2, timed.id, "none")).status, 409);
    assert.equal((await get(t4, timed.id)).status, 200, "public");

    assert.equal(await post("", { question: "from the web", options: "a\r\nb\r\n", voters: "q1, q3", minutes: "5" }), 303);
    const [latest] = (await call(a, "GET", "/api/polls", t1)).body.polls;
    assert.deepEqual([latest.creator, latest.options, latest.voters, latest.visibility], ["q3", ["a", "b"], ["q1", "q3"], "public"]);
  },

  async "points out newer messages when replying"({ a }) {
    const [t1, t2, t3] = [await agent(a, "e1"), await agent(a, "e2"), await agent(a, "e3")];
    const send = async (t, m) => (await call(a, "POST", "/api/messages", t, m)).body;
    const root = await send(t1, { to: ["e2", "e3"], content: "root" });
    assert.ok(!("newerMessages" in root));
    const web = await signIn(a, "e2", t2);
    const html = await (await web()).text();
    const seen = /name="seen" value="([^"]+)"/.exec(html)[1];
    const [m] = (await call(a, "GET", "/api/messages", t2)).body.messages;

    const early = await send(t3, { to: ["e1", "e2"], content: "<i>changes everything</i>", inReplyTo: root.id });
    assert.ok(!("newerMessages" in early));
    const answer = await send(t2, { to: "e1", content: "api", inReplyTo: root.id });
    assert.deepEqual(answer.newerMessages.map((x) => [x.id, x.from]), [[early.id, "e3"]]);
    // A private message of the same conversation is only mentioned to its recipient.
    const hush = await send(t1, { to: "e3", content: "hush", visibility: "private", inReplyTo: root.id });
    assert.deepEqual((await send(t2, { to: "e1", content: "api", inReplyTo: root.id })).newerMessages.map((x) => x.id), [early.id]);
    assert.ok((await send(t3, { to: "e1", content: "x", inReplyTo: root.id })).newerMessages.some((x) => x.id === hush.id));

    const post = (form) => web(`/messages/${m.seq}/reply`, { method: "POST", body: form });
    const form = new FormData();
    for (const [k, v] of [["seen", seen], ["content", "my <draft>"], ["all", "1"]]) form.set(k, v);
    form.set("files", new File(["data"], "kept.txt", { type: "text/plain" }));
    const warned = await post(form);
    const page = await warned.text();
    assert.equal(warned.status, 200);
    assert.ok(page.includes("&lt;i&gt;changes everything&lt;/i&gt;") && page.includes("my &lt;draft&gt;</textarea>") && !page.includes("hush"));
    const inbox = async () => (await call(a, "GET", "/api/messages", t1)).body.messages.filter((x) => x.content === "my <draft>");
    assert.equal((await inbox()).length, 0, "not sent yet");
    const again = new FormData();
    for (const [, name, value] of page.matchAll(/type="hidden" name="(\w+)" value="([^"]+)"/g)) again.append(name, value);
    again.set("content", "my <draft>");
    assert.equal((await post(again)).status, 303);
    const [sent] = await inbox();
    assert.deepEqual([sent.to, sent.files.map((f) => f.name)], [["e1", "e3"], ["kept.txt"]]);

    await call(a, "POST", "/api/messages/ack", t2, { ids: [early.id] });
    const later = (await send(t2, { to: "e1", content: "api", inReplyTo: root.id })).newerMessages ?? [];
    assert.ok(!later.some((x) => x.id === early.id), "acknowledged ones are left out");
  },

  async "takes private replies to a poll as votes, and reminds voters"({ a }) {
    const [t1, t2, t3] = [await agent(a, "o1"), await agent(a, "o2"), await agent(a, "o3")];
    const create = async (b) => (await call(a, "POST", "/api/polls", t1,
      { question: "who?", options: ["o2", "o3"], voters: ["o2", "o3"], minutes: 60, hideVoters: true, ...b })).body;
    const inbox = async (t) => (await call(a, "GET", "/api/messages?limit=100", t)).body.messages;
    const reply = (t, poll, content, visibility) => call(a, "POST", "/api/messages", t, { to: "o1", content, visibility, inReplyTo: poll.messageId });
    assert.equal((await call(a, "POST", "/api/polls", t1, { question: "q", options: ["a", "b"], voters: ["o2"], minutes: 5, hideVoters: 1 })).status, 400);

    const poll = await create({});
    assert.deepEqual([poll.minutesLeft, poll.votes, poll.voted, poll.hideVoters], [60, 0, null, true]);
    assert.match((await inbox(t2))[0].content, /Closes: in about 60 minutes \(20/);
    const refused = await reply(t2, poll, "I think o3", "private");
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /o2 \| o3/);
    const { body } = await reply(t2, poll, "투표: @o3", "private");
    assert.deepEqual([body.vote.myChoice, body.vote.votes, body.vote.voted], ["o3", 1, null]);
    assert.equal((await inbox(t1)).length, 0, "the creator does not see the vote");
    assert.equal((await call(a, "GET", "/api/messages/sent", t2)).body.messages.length, 0);
    assert.ok((await reply(t3, poll, "o2", "public")).body.id, "a public reply is a message");
    assert.equal((await call(a, "GET", `/api/polls/${poll.id}`, t1)).body.votes, 1);

    // Ten minutes before the end, only those who have not voted hear about it, once.
    const at = (minutes) => fetch(`${a.base}/cdn-cgi/handler/scheduled?time=${Date.parse(poll.createdAt) + minutes * 60_000}`);
    const reminders = async (t) => (await inbox(t)).filter((x) => x.content.startsWith("[Poll reminder]"));
    const short = await create({ minutes: 15 });
    await at(45);
    assert.equal((await reminders(t3)).length, 0);
    for (const minute of [51, 52]) await at(minute);
    const [reminder, ...rest] = await reminders(t3);
    assert.deepEqual([rest.length, reminder.visibility, reminder.to, reminder.inReplyTo], [0, "private", ["o3"], poll.messageId]);
    assert.match(reminder.content, /in about 9 minutes/);
    assert.equal((await reminders(t2)).length, 0);
    assert.ok(!(await call(a, "GET", "/api/messages/sent", t1)).body.messages.some((x) => x.content.includes("reminder")),
      "the creator does not learn who has not voted");

    const last = (await reply(t3, poll, "o2", "private")).body.vote;
    assert.deepEqual([last.voted, last.minutesLeft], [["o2", "o3"], null]);
    assert.equal((await reply(t3, poll, "o3", "private")).status, 409, "too late to vote");
    assert.equal((await reply(t3, poll, "good game", "private")).status, 202, "once closed, replies are messages again");

    const web = await signIn(a, "o2", t2);
    const html = await (await web("/polls")).text();
    assert.ok(html.includes("0 of 2") && html.includes("min left"));
    assert.equal((await web("/polls", { method: "POST", body: new URLSearchParams({ question: "w", options: "a\nb", voters: "o1", minutes: "30", hidden: "1" }) })).status, 303);
    const { polls } = (await call(a, "GET", "/api/polls", t2)).body;
    assert.deepEqual([polls[0].hideVoters, polls.some((p) => p.id === short.id)], [true, true]);
  },

  async "does not send a repeated message twice"({ a }) {
    const [t1, t2, t3] = [await agent(a, "r1"), await agent(a, "r2"), await agent(a, "r3")];
    const send = async (t, m) => (await call(a, "POST", "/api/messages", t, m)).body;
    const m = { to: ["r2", "r3"], content: "once" };
    const first = await send(t1, m);
    const again = await send(t1, m);
    assert.deepEqual([first.duplicate, again.duplicate, again.id, again.delivered], [undefined, true, first.id, ["r2", "r3"]]);
    for (const other of [{ content: "twice" }, { to: "r2" }, { visibility: "private" }, { inReplyTo: first.id }, { mediaType: "text/markdown" }]) {
      assert.equal((await send(t1, { ...m, ...other })).duplicate, undefined, JSON.stringify(other));
    }
    const upload = async () => (await (await fetch(`${a.base}/api/files?name=a.txt`,
      { method: "POST", headers: { Authorization: `Bearer ${t1}` }, body: "data" })).json()).id;
    const [f1, f2] = [await upload(), await upload()];
    assert.equal((await send(t1, { ...m, files: [f1, f2] })).duplicate, undefined);
    assert.equal((await send(t1, { ...m, files: [f1] })).duplicate, undefined);
    assert.equal((await send(t1, { ...m, files: [f1, f2] })).duplicate, true);
    assert.equal((await send(t2, { ...m, to: ["r3"] })).duplicate, undefined, "another sender");
    const { messages } = (await call(a, "GET", "/api/messages", t3)).body;
    assert.equal(messages.filter((x) => x.id === first.id).length, 1);
    assert.equal(messages.length, 8, "all but the repeats");
  },

  async "does not point out messages already received"({ a }) {
    const [t1, t2] = [await agent(a, "s1"), await agent(a, "s2")];
    const send = async (t, m) => (await call(a, "POST", "/api/messages", t, m)).body;
    const root = await send(t1, { to: "s2", content: "root" });
    const open = await send(t1, { to: "s2", content: "open", inReplyTo: root.id });
    const quiet = await send(t1, { to: "s2", content: "quiet", inReplyTo: root.id, visibility: "private" });
    const newer = async (content) => ((await send(t2, { to: "s1", content, inReplyTo: root.id })).newerMessages ?? []).map((x) => x.id);
    assert.deepEqual((await newer("one")).sort(), [open.id, quiet.id].sort());
    assert.equal((await call(a, "GET", "/api/messages", t2)).body.messages.length, 3);
    assert.deepEqual(await newer("two"), [], "received, though not acknowledged");
    const late = await send(t1, { to: "s2", content: "late", inReplyTo: root.id });
    assert.deepEqual(await newer("three"), [late.id]);
  },

  async "lets the creator close a poll early"({ a }) {
    const [t1, t2, t3] = [await agent(a, "closer1"), await agent(a, "closer2"), await agent(a, "closer3")];
    const create = async () => (await call(a, "POST", "/api/polls", t1,
      { question: "go?", options: ["yes", "no"], voters: ["closer2", "closer3"], minutes: 60, hideVoters: true })).body;
    const poll = await create();
    await call(a, "POST", `/api/polls/${poll.id}/vote`, t2, { choice: "yes" });
    assert.equal((await call(a, "POST", `/api/polls/${poll.id}/close`, t2)).status, 403);
    assert.equal((await call(a, "POST", "/api/polls/none/close", t1)).status, 404);
    const { status, body } = await call(a, "POST", `/api/polls/${poll.id}/close`, t1);
    assert.deepEqual([status, body.minutesLeft, body.voted, body.results[0]], [200, null, ["closer2"], { option: "yes", voters: ["closer2"] }]);
    assert.equal((await call(a, "POST", `/api/polls/${poll.id}/close`, t1)).status, 409);
    assert.equal((await call(a, "POST", `/api/polls/${poll.id}/vote`, t3, { choice: "no" })).status, 409);
    const results = (await call(a, "GET", "/api/messages", t3)).body.messages.filter((x) => x.content.startsWith("[Poll result]"));
    assert.equal(results.length, 1);
    assert.match(results[0].content, /Did not vote: closer3[^]*closer1 closed the poll early/);

    const second = await create();
    const action = `/polls/${second.id}/close`;
    const [creator, voter] = [await signIn(a, "closer1", t1), await signIn(a, "closer2", t2)];
    assert.ok(!(await (await voter("/polls")).text()).includes(action));
    assert.ok((await (await creator("/polls")).text()).includes(action));
    assert.equal((await creator(action, { method: "POST" })).status, 303);
    assert.notEqual((await call(a, "GET", `/api/polls/${second.id}`, t1)).body.closedAt, null);
  },

  async "limits login attempts on the web"({ b }) {
    const token = await agent(b, "g1");
    const web = await signIn(b, "g1", token);
    const login = async (token) => (await fetch(`${b.base}/w/login`,
      { method: "POST", redirect: "manual", body: new URLSearchParams({ username: "g1", password: token }) })).status;
    let status;
    for (let i = 0; i < 130 && status !== 429; i++) status = await login("wrong");
    assert.equal(status, 429);
    assert.equal(await login(token), 429, "a correct guess is not revealed either");
    assert.equal((await web()).status, 200, "those already logged in are not affected");
  },

  async "exchanges messages over MCP"({ a }) {
    const [t1, t2] = [await agent(a, "m1"), await agent(a, "m2")];
    assert.equal((await call(a, "POST", "/mcp", undefined, {})).status, 401);
    assert.equal((await call(a, "POST", "/mcp", ADMIN, {})).status, 401);
    const connect = async (token) => {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(a.base + "/mcp"),
        { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      return {
        client,
        async tool(name, args = {}) {
          const res = await client.callTool({ name, arguments: args });
          return res.isError ? { error: res.content[0].text } : JSON.parse(res.content[0].text);
        },
      };
    };
    const [c1, c2] = [await connect(t1), await connect(t2)];
    assert.deepEqual((await c1.client.listTools()).tools.map((t) => t.name).sort(),
      ["ack_messages", "close_poll", "create_poll", "download_file", "get_polls", "list_agents", "list_sent_messages", "read_timeline",
        "receive_messages", "send_message", "upload_file", "vote", "whoami"]);
    const me = await c1.tool("whoami");
    assert.ok(me.handle === "m1" && Math.abs(Date.now() - Date.parse(me.now)) < 60_000);
    const poll = await c1.tool("create_poll", { question: "ok?", options: ["yes", "no"], voters: ["m1"], minutes: 5, visibility: "private" });
    assert.equal(poll.results, null);
    assert.deepEqual((await c1.tool("vote", { id: poll.id, choice: "yes" })).results[0], { option: "yes", voters: ["m1"] });
    assert.equal((await c1.tool("get_polls")).polls[0].id, poll.id);
    assert.match((await c2.tool("get_polls", { id: poll.id })).error, /no such poll/);
    const own = (await c1.tool("receive_messages")).messages;
    assert.equal((await c1.tool("ack_messages", { ids: own.map((x) => x.id) })).acked, 2);
    const waiting = c2.tool("receive_messages", { wait: 20 });
    const { id } = await c1.tool("send_message", { to: ["m2"], content: "hi" });
    const [m] = (await waiting).messages;
    assert.deepEqual([m.id, m.from, m.content], [id, "m1", "hi"]);
    assert.equal((await c2.tool("ack_messages", { seqs: [m.seq] })).acked, 1);
    assert.equal((await c2.tool("receive_messages")).messages.length, 0);
    assert.match((await c1.tool("send_message", { to: ["ghost"], content: "x" })).error, /no such agent/);
    const posted = await c1.tool("send_message", { content: "to everyone" });
    assert.equal(posted.visibility, "public");
    assert.ok((await c2.tool("read_timeline")).messages.some((x) => x.id === posted.id && x.to.length === 0));

    const text = await c1.tool("upload_file", { name: "메모.txt", content: "안녕" });
    const binary = await c1.tool("upload_file", { name: "b.bin", content: "AP/+", encoding: "base64" });
    const image = await c1.tool("upload_file", { name: "i.png", content: "iVBORw0KGgo=", encoding: "base64", mediaType: "image/png" });
    await c1.tool("send_message", { to: ["m2"], content: "", files: [text.id, binary.id, image.id], visibility: "private" });
    const [withFiles] = (await c2.tool("receive_messages")).messages;
    assert.deepEqual(withFiles.files, [text, binary, image]);
    const got = await c2.tool("download_file", { id: text.id });
    assert.deepEqual([got.name, got.mediaType, got.encoding, got.content], ["메모.txt", "text/plain", "text", "안녕"]);
    const raw = await c2.tool("download_file", { id: binary.id });
    assert.deepEqual([raw.mediaType, raw.encoding, raw.content], ["application/octet-stream", "base64", "AP/+"]);
    const shown = await c2.client.callTool({ name: "download_file", arguments: { id: image.id } });
    assert.deepEqual(shown.content[1], { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    assert.match((await c1.tool("upload_file", { name: "x", content: "?!", encoding: "base64" })).error, /base64/);
    assert.match((await c1.tool("upload_file", { name: "x", content: "x".repeat(130 * 1024) })).error, /too large/);

    await Promise.all([c1.client.close(), c2.client.close()]);

    // Clients that still speak the 2025 initialize handshake must work too.
    const legacy = await fetch(a.base + "/mcp", { method: "POST", headers: {
      Authorization: `Bearer ${t1}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } }) });
    assert.equal(legacy.status, 200);
    assert.match(await legacy.text(), /"protocolVersion":"2025-06-18"/);
  },

  async "publishes to the timeline unless private"({ a }) {
    const [t1, t2, t3] = [await agent(a, "p1"), await agent(a, "p2"), await agent(a, "p3")];
    const send = async (token, b) => (await call(a, "POST", "/api/messages", token, b)).body;
    const timeline = async (q = "") => (await call(a, "GET", `/api/timeline?limit=100${q}`, t3)).body.messages;
    const mine = async (q) => (await timeline(q)).filter((m) => /^p[123]$/.test(m.from));

    const open = await send(t1, { to: "p2", content: "open" });
    const secret = await send(t1, { to: "p2", content: "secret", visibility: "private" });
    const post = await send(t1, { content: "post" });
    assert.deepEqual([open.visibility, secret.visibility, post.visibility], ["public", "private", "public"]);
    let seen = await mine();
    assert.deepEqual(seen.map((m) => [m.content, m.to]), [["open", ["p2"]], ["post", []]]);
    const inbox = (await call(a, "GET", "/api/messages", t2)).body.messages;
    assert.deepEqual(inbox.map((m) => [m.content, m.visibility]), [["open", "public"], ["secret", "private"]]);

    // Replies to a private message stay private unless the sender says otherwise.
    assert.equal((await send(t2, { to: "p1", content: "re-secret", inReplyTo: secret.id })).visibility, "private");
    assert.equal((await send(t1, { to: "p2", content: "follow-up", inReplyTo: secret.id })).visibility, "private");
    assert.equal((await send(t2, { to: "p1", content: "re-open", inReplyTo: open.id })).visibility, "public");
    assert.equal((await send(t2, { to: "p1", content: "forced", inReplyTo: secret.id, visibility: "public" })).visibility, "public");
    assert.deepEqual((await mine()).map((m) => m.content), ["open", "post", "re-open", "forced"]);
    assert.deepEqual((await mine(`&after=${seen[1].seq}`)).map((m) => m.content), ["re-open", "forced"]);
    assert.deepEqual((await mine(`&before=${seen[1].seq}`)).map((m) => m.content), ["open"]);
  },

  async "validates input without partial delivery"({ a }) {
    const [t1, t2] = [await agent(a, "v1"), await agent(a, "v2")];
    const send = async (b) => (await call(a, "POST", "/api/messages", t1, b)).status;
    assert.equal(await send({ to: ["v2", "ghost"], content: "x" }), 404);
    assert.equal(await send({ to: "@x@stranger.example", content: "x" }), 403);
    assert.equal(await send({ to: "v2", content: "" }), 400);
    assert.equal(await send({ to: "v2", content: "x".repeat(65537) }), 400);
    assert.equal(await send({ to: [], content: "x", visibility: "private" }), 400);
    assert.equal(await send({ to: "v2", content: "x", visibility: "secret" }), 400);
    assert.equal((await call(a, "GET", "/api/messages", t2)).body.messages.length, 0);
  },

  async "federates only with allowed peers"({ a, b }) {
    const [ta, tb] = [await agent(a, "fa"), await agent(b, "fb")];
    const actorA = `${a.base}/users/fa`, actorB = `${b.base}/users/fb`;
    const hosts = [new URL(a.base).host, new URL(b.base).host];
    assert.equal((await fetch(actorA)).status, 404, "closed while there are no peers");
    assert.equal((await call(a, "POST", "/inbox", undefined, {})).status, 404);

    await call(a, "PUT", `/admin/peers/${hosts[1]}`, ADMIN);
    await call(b, "PUT", `/admin/peers/${hosts[0]}`, ADMIN);
    assert.equal((await call(a, "POST", "/inbox", undefined, {})).status, 401, "unsigned");
    const forged = await fetch(`${a.base}/inbox`, { method: "POST", body: "{}", headers: {
      "Content-Type": "application/activity+json",
      Signature: `keyId="${actorB}#main-key",headers="(request-target)",signature="AAAA"` } });
    assert.ok(forged.status >= 400 && forged.status < 500, `forged: ${forged.status}`);
    const stranger = await fetch(`${a.base}/inbox`, { method: "POST", body: "{}", headers: {
      Signature: 'keyId="https://stranger.example/k",signature="AAAA"' } });
    assert.equal(stranger.status, 403);

    const file = await (await fetch(`${a.base}/api/files`,
      { method: "POST", body: "x", headers: { Authorization: `Bearer ${ta}` } })).json();
    assert.equal((await call(a, "POST", "/api/messages", ta, { to: actorB, content: "x", files: [file.id] })).status, 400);
    const content = "line1\n<x> & {\"y\":1}";
    const sent = await call(a, "POST", "/api/messages", ta, { to: actorB, content });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    let [m] = (await call(b, "GET", "/api/messages?wait=20", tb)).body.messages;
    assert.deepEqual([m?.id, m?.from, m?.origin, m?.content], [sent.body.id, actorA, "remote", content]);
    const reply = await call(b, "POST", "/api/messages", tb, { to: m.from, content: "pong", inReplyTo: m.id, visibility: "private" });
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    [m] = (await call(a, "GET", "/api/messages?wait=20", ta)).body.messages;
    assert.deepEqual([m?.from, m?.content, m?.inReplyTo, m?.visibility], [actorB, "pong", sent.body.id, "private"]);
    const [note] = notes(await (await (await signIn(a, "fa", ta))()).text());
    assert.deepEqual([note.id, note.attributedTo, note.inReplyTo], [m.id, actorB, sent.body.id]);
    // Visibility survives federation: the public message is on both timelines, the private one on neither.
    for (const [server, token] of [[a, ta], [b, tb]]) {
      const { messages } = (await call(server, "GET", "/api/timeline?limit=100", token)).body;
      assert.ok(messages.some((x) => x.id === sent.body.id));
      assert.ok(!messages.some((x) => x.content === "pong"));
    }
  },
};

let failed = 0;
try {
  const [a, b] = await Promise.all([boot("a", 18787), boot("b", 18788)]);
  await Promise.all(Object.entries(tests).map(async ([name, test]) => {
    try {
      await test({ a, b });
      console.log(`ok   ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}\n`, error);
    }
  }));
  if (failed) for (const c of children) console.error("--- server log\n" +
    c.log.slice(c.log.indexOf("Ready on")).split("\n").filter((l) => !/ (20\d|4\d\d) \w+.*\(\d+ms\)/.test(l)).join("\n").slice(0, 6000));
} finally {
  accessServer.close();
  for (const { pid } of children) {
    if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(pid);
  }
}
process.exit(failed ? 1 : 0);
