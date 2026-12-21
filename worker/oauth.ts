// AI assistants (Claude, ChatGPT and any other MCP client) reach Remaivo at
// /mcp, signed in with OAuth 2.1 the way remote MCP connectors expect:
//
// 1. The assistant finds this server's OAuth endpoints from the
//    /.well-known metadata and registers itself (dynamic client registration).
// 2. It sends the person to /oauth/authorize. They sign in with the Remaivo
//    password as usual, pick a profile, and approve read-only or full access.
// 3. The assistant swaps the one-time code (checked with PKCE) for an access
//    token and a refresh token, and calls /mcp with the access token.
//
// Each approval is one row in auth_grants holding that connection's current
// tokens; refreshing replaces the access token, and the refresh token too
// unless the assistant has a client secret. Tokens are random and stored only
// as hashes that also cover the password, like sessions, so changing the password
// disconnects every assistant. A profile can see and disconnect its
// assistants at /auth/connections.

import {
  type AuthEnv, type Profile, PROFILE_SUB, avatar, badge, credentialKey, currentSession, escape, isHttps,
  page, profileList, profilesPath, randomToken, redirect, sameOrigin, sameText, sha256, themed,
} from "./auth.ts";

const ACCESS_LIFETIME = 60 * 60;
const REFRESH_LIFETIME = 90 * 24 * 60 * 60;
const CODE_LIFETIME = 10 * 60;
const MAX_CLIENTS = 200;
// Registrations that were never approved are removed after a day.
const UNUSED_CLIENT_LIFETIME = 24 * 60 * 60;
export const READ = "read";
export const WRITE = "read write";
const now = () => Math.floor(Date.now() / 1000);

// The address assistants use for this server. Behind a proxy the request may
// arrive as plain HTTP, so APP_ORIGIN or X-Forwarded-Proto decide the scheme.
export function publicOrigin(request: Request, env: AuthEnv) {
  if (env.APP_ORIGIN) return env.APP_ORIGIN.replace(/\/+$/, "");
  const url = new URL(request.url);
  return `${isHttps(request) ? "https:" : url.protocol}//${url.host}`;
}

// The machine-to-machine endpoints carry bearer tokens, never cookies, so any
// origin may call them (browser-based MCP clients and inspectors need this).
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};
export function withCors(response: Response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
export const preflight = () => new Response(null, { status: 204, headers: CORS });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  withCors(Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } }));
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
async function s256(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
const tokenHash = (token: string, key: string) => sha256(token + "." + key);

export const resourceMetadataUrl = (request: Request, env: AuthEnv) => `${publicOrigin(request, env)}/.well-known/oauth-protected-resource/mcp`;

function protectedResource(request: Request, env: AuthEnv) {
  const origin = publicOrigin(request, env);
  return json({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ["read", "write"],
    bearer_methods_supported: ["header"],
    resource_name: "Remaivo",
  }, 200, { "Cache-Control": "public, max-age=3600" });
}

function authorizationServer(request: Request, env: AuthEnv) {
  const origin = publicOrigin(request, env);
  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["read", "write"],
    service_documentation: `${origin}/auth/connections`,
  }, 200, { "Cache-Control": "public, max-age=3600" });
}

// Web clients return to an HTTPS address; desktop clients to a loopback
// address or their own app scheme. Nothing that would run in this page.
const BLOCKED_SCHEMES = ["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "filesystem:"];
export function validRedirect(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2000) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !BLOCKED_SCHEMES.includes(url.protocol);
}

type Client = { client_id: string; client_name: string; redirect_uris: string; secret_hash: string | null };

async function register(request: Request, env: AuthEnv) {
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "Send the client metadata as JSON.");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirect)) {
    return oauthError("invalid_redirect_uri", "Give one to ten redirect URIs: HTTPS, a loopback address, or an app scheme.");
  }
  const types = body.grant_types;
  if (Array.isArray(types) && !types.every(t => t === "authorization_code" || t === "refresh_token")) {
    return oauthError("invalid_client_metadata", "Only the authorization_code and refresh_token grants are supported.");
  }
  const method = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) {
    return oauthError("invalid_client_metadata", "Use none, client_secret_post or client_secret_basic.");
  }
  const name = (typeof body.client_name === "string" ? body.client_name : "").replace(/\s+/g, " ").trim().slice(0, 80) || "AI assistant";
  await env.DB.prepare("DELETE FROM auth_clients WHERE created_at < ? AND client_id NOT IN (SELECT client_id FROM auth_grants) AND client_id NOT IN (SELECT client_id FROM auth_codes)")
    .bind(now() - UNUSED_CLIENT_LIFETIME).run();
  const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM auth_clients").first<{ total: number }>();
  if (Number(count?.total || 0) >= MAX_CLIENTS) return oauthError("temporarily_unavailable", "Too many assistants are registered. Disconnect unused ones and try again.", 503);

  const clientId = crypto.randomUUID();
  const secret = method === "none" ? null : randomToken();
  const issued = now();
  await env.DB.prepare("INSERT INTO auth_clients (client_id, client_name, redirect_uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(clientId, name, JSON.stringify(uris), secret ? await sha256(secret) : null, issued).run();
  return json({
    client_id: clientId,
    client_id_issued_at: issued,
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: method,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
  }, 201);
}

const findClient = (env: AuthEnv, clientId: string) =>
  env.DB.prepare("SELECT client_id, client_name, redirect_uris, secret_hash FROM auth_clients WHERE client_id = ?").bind(clientId).first<Client>();

// The parts of an authorization request, checked. Problems with the client or
// its redirect address are shown here; anything else goes back to the client.
type AuthRequest = { client: Client; redirectUri: string; state: string; challenge: string; scope: string };
async function readAuthRequest(params: URLSearchParams | FormData, env: AuthEnv): Promise<{ page: string } | { back: string; redirectUri: string; state: string } | AuthRequest> {
  const get = (name: string) => { const v = params.get(name); return typeof v === "string" ? v : ""; };
  const client = await findClient(env, get("client_id"));
  if (!client) return { page: "This assistant is not registered with this Remaivo server. Remove it in the assistant and add it again." };
  const redirectUri = get("redirect_uri");
  const registered = JSON.parse(client.redirect_uris) as string[];
  if (!registered.includes(redirectUri)) return { page: "This assistant asked to return to an address it did not register." };
  const state = get("state");
  if (get("response_type") !== "code") return { back: "unsupported_response_type", redirectUri, state };
  if (get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(get("code_challenge"))) return { back: "invalid_request", redirectUri, state };
  // Anyone may ask for write access; the person decides on the consent page.
  const requested = get("scope").split(/\s+/).filter(Boolean);
  const scope = requested.length && !requested.includes("write") ? READ : WRITE;
  return { client, redirectUri, state, challenge: get("code_challenge"), scope };
}

function backTo(redirectUri: string, values: Record<string, string>) {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(values)) if (value) url.searchParams.set(name, value);
  return redirect(url.toString());
}

function errorPage(request: Request, message: string, status = 400) {
  return themed(request, page("Can't connect", `<h1>Can't connect</h1><p>${escape(message)}</p><p><a href="/">Back to Remaivo</a></p>`, status));
}

const CONSENT_STYLE = "<style>.options{display:grid;gap:8px}.option{display:flex;gap:10px;align-items:flex-start;margin:0;padding:10px 12px;border:1px solid var(--border);border-radius:8px;cursor:pointer}.option input{width:auto;margin:3px 0 0}.option:has(:checked){border-color:var(--accent);background:var(--soft)}.option small{display:block;color:var(--muted)}button.secondary{margin-top:10px;background:var(--soft);color:var(--text)}.grants{list-style:none;padding:0;margin:0 0 18px;display:grid;gap:10px}.grants li{border:1px solid var(--border);border-radius:10px;padding:12px}.grants strong{display:block}.grants small{display:block;color:var(--muted);margin-top:2px}.grants form{margin:0}.grants button{margin-top:10px;padding:8px}.address{display:block;word-break:break-all;background:var(--soft);padding:8px 10px;border-radius:8px;margin:0 0 18px}</style>";

async function consentPage(request: Request, env: AuthEnv, auth: AuthRequest, userId: string, url: URL) {
  const profiles = await profileList(env);
  const index = Math.max(0, profiles.findIndex(p => p.user_id === userId));
  const profile = profiles[index] as Profile;
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type", "scope"]
    .map(name => `<input type="hidden" name="${name}" value="${escape(url.searchParams.get(name) ?? "")}">`).join("");
  const target = new URL(auth.redirectUri);
  const where = target.protocol === "https:" || target.protocol === "http:" ? target.host : target.protocol.slice(0, -1);
  const writeChoice = auth.scope === WRITE
    ? `<label class="option"><input type="radio" name="access" value="write" checked><span>Read and make changes<small>Add, edit and delete activity, accounts, plans and goals.</small></span></label>`
    : "";
  const here = url.pathname + url.search;
  const body = `${CONSENT_STYLE}<div class="preview">${badge(profile, index, true)}</div>
<h1>Connect ${escape(auth.client.client_name)}?</h1>
<p>${escape(auth.client.client_name)} wants to use Remaivo as ${escape(profile.display_name)}.</p>
<form method="post" action="/oauth/authorize">${hidden}
<fieldset class="options"><legend>Access</legend>${writeChoice}
<label class="option"><input type="radio" name="access" value="read"${writeChoice ? "" : " checked"}><span>Read only<small>See balances, activity, plans, goals and insights.</small></span></label></fieldset>
<p class="hint">You will return to ${escape(where)}. Only connect assistants you trust; you can disconnect them at any time under Connected apps.</p>
<button name="decision" value="allow">Allow</button><button class="secondary" name="decision" value="deny">Cancel</button></form>
<p class="links"><a href="${escape(profilesPath(here))}">Use another profile</a><span></span></p>`;
  const response = page("Connect an assistant", body);
  // Chrome applies form-action to the redirect after the form, so the
  // assistant's return address has to be allowed too.
  const formTarget = target.protocol === "https:" || target.protocol === "http:" ? target.origin : target.protocol;
  response.headers.set("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formTarget}; frame-ancestors 'none'`);
  return themed(request, response);
}

async function authorize(request: Request, env: AuthEnv, url: URL) {
  const session = await currentSession(request, env);
  if (request.method === "GET") {
    const here = url.pathname + url.search;
    const auth = await readAuthRequest(url.searchParams, env);
    if ("page" in auth) return errorPage(request, auth.page);
    if ("back" in auth) return backTo(auth.redirectUri, { error: auth.back, state: auth.state, iss: publicOrigin(request, env) });
    if (!session) return redirect(`/auth/login?return_to=${encodeURIComponent(here)}`);
    if (!session.chosen) return redirect(profilesPath(here));
    return consentPage(request, env, auth, session.userId, url);
  }
  if (request.method !== "POST") return errorPage(request, "Method not allowed.", 405);
  if (!sameOrigin(request, env)) return errorPage(request, "Request origin is not allowed.", 403);
  const data = await request.formData().catch(() => null);
  if (!data) return errorPage(request, "Something went wrong. Start connecting again from the assistant.");
  const auth = await readAuthRequest(data, env);
  if ("page" in auth) return errorPage(request, auth.page);
  const iss = publicOrigin(request, env);
  if ("back" in auth) return backTo(auth.redirectUri, { error: auth.back, state: auth.state, iss });
  if (!session?.chosen) return errorPage(request, "Your session ended. Start connecting again from the assistant.", 401);
  if (data.get("decision") !== "allow") return backTo(auth.redirectUri, { error: "access_denied", state: auth.state, iss });
  const key = await credentialKey(env);
  if (!key) return errorPage(request, "Remaivo isn't set up yet.", 503);
  const scope = data.get("access") === "write" && auth.scope === WRITE ? WRITE : READ;
  const code = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM auth_codes WHERE expires_at <= ?").bind(now()),
    env.DB.prepare("INSERT INTO auth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await tokenHash(code, key), auth.client.client_id, session.userId, auth.redirectUri, auth.challenge, scope, now() + CODE_LIFETIME),
  ]);
  return backTo(auth.redirectUri, { code, state: auth.state, iss });
}

// Client credentials from the form body or an HTTP Basic header.
function clientCredentials(request: Request, form: URLSearchParams) {
  const basic = request.headers.get("authorization")?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic) {
    try {
      const [id, secret] = atob(basic).split(":").map(decodeURIComponent);
      return { clientId: id ?? "", secret: secret ?? "" };
    } catch { /* fall through to the form */ }
  }
  return { clientId: form.get("client_id") ?? "", secret: form.get("client_secret") ?? "" };
}
async function authenticClient(env: AuthEnv, request: Request, form: URLSearchParams) {
  const { clientId, secret } = clientCredentials(request, form);
  const client = clientId ? await findClient(env, clientId) : null;
  if (!client) return null;
  if (client.secret_hash && !sameText(await sha256(secret), client.secret_hash)) return null;
  return client;
}
async function formOf(request: Request) {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    return new URLSearchParams(Object.entries(body).filter(([, v]) => typeof v === "string") as [string, string][]);
  }
  return new URLSearchParams(await request.text().catch(() => ""));
}

function issue(scope: string) {
  const access = randomToken(), refresh = randomToken();
  return { access, refresh, body: { access_token: access, token_type: "Bearer", expires_in: ACCESS_LIFETIME, refresh_token: refresh, scope } };
}

async function token(request: Request, env: AuthEnv) {
  if (request.method !== "POST") return oauthError("invalid_request", "Use POST.", 405);
  const form = await formOf(request);
  const client = await authenticClient(env, request, form);
  if (!client) return oauthError("invalid_client", "Unknown client or wrong client secret.", 401);
  const key = await credentialKey(env);
  if (!key) return oauthError("invalid_grant", "Remaivo isn't set up yet.");
  const grantType = form.get("grant_type");

  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    // Taking the code deletes it, so it works once even if two requests race.
    const row = await env.DB.prepare("DELETE FROM auth_codes WHERE code_hash = ? RETURNING client_id, user_id, redirect_uri, code_challenge, scope, expires_at")
      .bind(await tokenHash(code, key)).first<{ client_id: string; user_id: string; redirect_uri: string; code_challenge: string; scope: string; expires_at: number }>();
    if (!row || row.expires_at <= now() || row.client_id !== client.client_id || row.redirect_uri !== (form.get("redirect_uri") ?? row.redirect_uri)) {
      return oauthError("invalid_grant", "This code is invalid or has expired. Connect again.");
    }
    if (!sameText(await s256(form.get("code_verifier") ?? ""), row.code_challenge)) return oauthError("invalid_grant", "The PKCE code verifier does not match.");
    const profile = await env.DB.prepare("SELECT user_id FROM auth_identities WHERE user_id = ? AND google_sub LIKE ?").bind(row.user_id, PROFILE_SUB).first();
    if (!profile) return oauthError("invalid_grant", "That profile no longer exists.");
    const tokens = issue(row.scope);
    const t = now();
    await env.DB.prepare("INSERT INTO auth_grants (id, user_id, client_id, client_name, scope, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), row.user_id, client.client_id, client.client_name, row.scope, await tokenHash(tokens.access, key), t + ACCESS_LIFETIME, await tokenHash(tokens.refresh, key), t + REFRESH_LIFETIME, t, t).run();
    return json(tokens.body);
  }

  if (grantType === "refresh_token") {
    const given = form.get("refresh_token") ?? "";
    const presented = await tokenHash(given, key);
    const grant = await env.DB.prepare("SELECT id, client_id, scope FROM auth_grants WHERE refresh_hash = ? AND refresh_expires_at > ?").bind(presented, now()).first<{ id: string; client_id: string; scope: string }>();
    if (!grant || grant.client_id !== client.client_id) return oauthError("invalid_grant", "This connection has ended. Connect again.");
    const tokens = issue(grant.scope);
    // A client with a secret proves itself on every refresh, so it keeps its
    // refresh token, as Gemini expects. Public clients get a new one each time.
    const refresh = client.secret_hash ? given : tokens.refresh;
    const t = now();
    const updated = await env.DB.prepare("UPDATE auth_grants SET access_hash = ?, access_expires_at = ?, refresh_hash = ?, refresh_expires_at = ?, last_used_at = ? WHERE id = ? AND refresh_hash = ?")
      .bind(await tokenHash(tokens.access, key), t + ACCESS_LIFETIME, await tokenHash(refresh, key), t + REFRESH_LIFETIME, t, grant.id, presented).run();
    if (!Number(updated.meta.changes)) return oauthError("invalid_grant", "This refresh token was already used.");
    return json({ ...tokens.body, refresh_token: refresh });
  }
  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

// RFC 7009: an assistant ending its own connection. Unknown tokens are fine.
async function revoke(request: Request, env: AuthEnv) {
  if (request.method !== "POST") return oauthError("invalid_request", "Use POST.", 405);
  const form = await formOf(request);
  const client = await authenticClient(env, request, form);
  if (!client) return oauthError("invalid_client", "Unknown client or wrong client secret.", 401);
  const key = await credentialKey(env);
  if (key) {
    const hash = await tokenHash(form.get("token") ?? "", key);
    await env.DB.prepare("DELETE FROM auth_grants WHERE client_id = ? AND (access_hash = ? OR refresh_hash = ?)").bind(client.client_id, hash, hash).run();
  }
  return json({});
}

export type Connection = { grantId: string; userId: string; email: string; displayName: string; avatar: { color: string; icon: string }; canWrite: boolean };

// The profile and access behind a bearer token, or null.
export async function verifyBearer(request: Request, env: AuthEnv): Promise<Connection | null> {
  const value = request.headers.get("authorization")?.match(/^Bearer\s+([A-Za-z0-9_-]{43})$/i)?.[1];
  if (!value) return null;
  const key = await credentialKey(env);
  if (!key) return null;
  const t = now();
  const row = await env.DB.prepare("SELECT g.id, g.scope, g.last_used_at, i.user_id, i.email, i.display_name, i.avatar_color, i.avatar_icon FROM auth_grants g JOIN auth_identities i ON i.user_id = g.user_id WHERE g.access_hash = ? AND g.access_expires_at > ? AND i.google_sub LIKE ?")
    .bind(await tokenHash(value, key), t, PROFILE_SUB)
    .first<{ id: string; scope: string; last_used_at: number; user_id: string; email: string; display_name: string; avatar_color: string; avatar_icon: string }>();
  if (!row) return null;
  // Last used is shown on the connections page; a few minutes' precision is enough.
  if (t - row.last_used_at > 300) await env.DB.prepare("UPDATE auth_grants SET last_used_at = ? WHERE id = ?").bind(t, row.id).run();
  const { color, icon } = avatar(row);
  return { grantId: row.id, userId: row.user_id, email: row.email, displayName: row.display_name, avatar: { color, icon }, canWrite: row.scope === WRITE };
}

const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);

// The current profile's assistants, each with a Disconnect button.
async function connections(request: Request, env: AuthEnv) {
  const url = new URL(request.url);
  const session = await currentSession(request, env);
  if (!session) return redirect(`/auth/login?return_to=${encodeURIComponent(url.pathname)}`);
  if (!session.chosen) return redirect(profilesPath(url.pathname));
  if (request.method === "POST") {
    if (!sameOrigin(request, env)) return errorPage(request, "Request origin is not allowed.", 403);
    const data = await request.formData().catch(() => null);
    await env.DB.prepare("DELETE FROM auth_grants WHERE id = ? AND user_id = ?").bind(String(data?.get("grant") ?? ""), session.userId).run();
    return redirect("/auth/connections");
  }
  if (request.method !== "GET") return errorPage(request, "Method not allowed.", 405);
  const grants = await env.DB.prepare("SELECT id, client_name, scope, created_at, last_used_at FROM auth_grants WHERE user_id = ? ORDER BY created_at DESC")
    .bind(session.userId).all<{ id: string; client_name: string; scope: string; created_at: number; last_used_at: number }>();
  const list = grants.results.map(g => `<li><strong>${escape(g.client_name)}</strong><small>${g.scope === WRITE ? "Read and make changes" : "Read only"}</small>
<small>Connected ${day(g.created_at)}</small><small>Last used ${day(g.last_used_at)}</small>
<form method="post" action="/auth/connections"><input type="hidden" name="grant" value="${escape(g.id)}"><button class="secondary">Disconnect</button></form></li>`).join("");
  const body = `${CONSENT_STYLE}<h1>Connected apps</h1>
${list ? `<ul class="grants">${list}</ul>` : "<p>No assistants are connected to this profile.</p>"}
<p>To connect Claude, ChatGPT or another assistant, add a custom connector with this address:</p>
<code class="address">${escape(publicOrigin(request, env))}/mcp</code>
<p class="links"><a href="/">Back to Remaivo</a><a href="/auth/profiles">Profiles</a></p>`;
  return themed(request, page("Connected apps", body));
}

// Handles the OAuth endpoints and the connections page; null for anything else.
export async function handleOAuth(request: Request, env: AuthEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const machine = path.startsWith("/.well-known/oauth-") || path === "/oauth/token" || path === "/oauth/register" || path === "/oauth/revoke";
  if (machine && request.method === "OPTIONS") return preflight();
  if (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp") return protectedResource(request, env);
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/oauth-authorization-server/mcp") return authorizationServer(request, env);
  if (path === "/oauth/register") return request.method === "POST" ? register(request, env) : oauthError("invalid_request", "Use POST.", 405);
  if (path === "/oauth/token") return token(request, env);
  if (path === "/oauth/revoke") return revoke(request, env);
  if (path === "/oauth/authorize") return authorize(request, env, url);
  if (path === "/auth/connections") return connections(request, env);
  return null;
}
