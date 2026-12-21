import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { handleAuth } from '../worker/auth.ts';
import { handleOAuth, verifyBearer, validRedirect } from '../worker/oauth.ts';
import { handleMcp, merchantWords } from '../worker/mcp.ts';
import { rateLimitGroup } from '../worker/rate-limit.ts';

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of fs.readdirSync('cloudflare/migrations').filter(name => name.endsWith('.sql')).sort()) sqlite.exec(fs.readFileSync(`cloudflare/migrations/${file}`, 'utf8'));
  class Statement {
    constructor(sql, args = []) { this.sql = sql; this.args = args; }
    bind(...args) { return new Statement(this.sql, args); }
    async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
    async all() { return { results: sqlite.prepare(this.sql).all(...this.args) }; }
    async run() { return { meta: { changes: sqlite.prepare(this.sql).run(...this.args).changes } }; }
  }
  const DB = { prepare: sql => new Statement(sql), batch: async statements => {
    sqlite.exec('BEGIN');
    try { const results = []; for (const s of statements) results.push(await s.run()); sqlite.exec('COMMIT'); return results; }
    catch (e) { sqlite.exec('ROLLBACK'); throw e; }
  } };
  return { sqlite, DB };
}

const origin = 'https://money.example.com';
const host = 'money.example.com';
const callback = 'https://claude.ai/api/mcp/auth_callback';
const route = (env, path, init = {}) => handleOAuth(new Request(origin + path, init), env);
const b64 = buffer => buffer.toString('base64url');
const pkce = () => { const verifier = b64(crypto.randomBytes(32)); return { verifier, challenge: b64(crypto.createHash('sha256').update(verifier).digest()) }; };
const form = fields => ({ method: 'POST', body: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

async function signIn(env, index = 0) {
  const login = await handleAuth(new Request(origin + '/auth/login', { method: 'POST', body: new URLSearchParams({ password: 'long enough pw' }), headers: { origin, host } }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const picker = await (await handleAuth(new Request(origin + '/auth/profiles', { headers: { cookie } }), env)).text();
  const profile = [...picker.matchAll(/name="profile" value="([^"]+)"/g)][index][1];
  await handleAuth(new Request(origin + '/auth/profiles', { method: 'POST', body: new URLSearchParams({ profile }), headers: { origin, host, cookie } }), env);
  return cookie;
}
async function registerClient(env, body = { client_name: 'Claude', redirect_uris: [callback] }) {
  const response = await route(env, '/oauth/register', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  return { response, client: await response.json() };
}
function authorizeQuery(clientId, challenge, extra = {}) {
  return new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callback, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', ...extra });
}
async function approve(env, cookie, clientId, challenge, access = 'write', decision = 'allow') {
  const query = authorizeQuery(clientId, challenge);
  const response = await route(env, '/oauth/authorize', { method: 'POST', body: new URLSearchParams({ ...Object.fromEntries(query), access, decision }), headers: { origin, host, cookie } });
  assert.equal(response.status, 303);
  return new URL(response.headers.get('location'));
}
async function exchange(env, clientId, code, verifier) {
  const response = await route(env, '/oauth/token', form({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: callback }));
  return { status: response.status, body: await response.json() };
}
async function connect(env, access = 'write') {
  const cookie = await signIn(env);
  const { client } = await registerClient(env);
  const { verifier, challenge } = pkce();
  const code = (await approve(env, cookie, client.client_id, challenge, access)).searchParams.get('code');
  const { body } = await exchange(env, client.client_id, code, verifier);
  return { cookie, client, tokens: body };
}
const bearer = token => new Request(origin + '/mcp', { headers: { authorization: `Bearer ${token}` } });
const setup = () => { const { sqlite, DB } = database(); return { sqlite, env: { DB, REMAIVO_PLATFORM: 'cloudflare', REMAIVO_PASSWORD: 'long enough pw' } }; };

test('Assistants find the OAuth endpoints from the well-known metadata', async () => {
  const { env } = setup();
  const resource = await (await route(env, '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, `${origin}/mcp`);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const server = await route(env, '/.well-known/oauth-authorization-server');
  assert.equal(server.headers.get('access-control-allow-origin'), '*');
  const metadata = await server.json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.token_endpoint, `${origin}/oauth/token`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  // Behind a proxy the configured public address wins.
  const proxied = await (await handleOAuth(new Request('http://10.0.0.2:5007/.well-known/oauth-authorization-server'), { ...env, APP_ORIGIN: 'https://home.example.net' })).json();
  assert.equal(proxied.authorization_endpoint, 'https://home.example.net/oauth/authorize');
  assert.equal(await route(env, '/somewhere-else'), null);
});

test('Only safe return addresses can be registered', async () => {
  const { env } = setup();
  for (const uri of [callback, 'http://localhost:6274/oauth/callback', 'http://127.0.0.1:33418/callback', 'cursor://anysphere.cursor-retrieval/oauth/callback']) assert.ok(validRedirect(uri), uri);
  for (const uri of ['javascript:alert(1)', 'data:text/html,hi', 'http://evil.example.com/cb', 'https://claude.ai/cb#frag', 'file:///etc/passwd', 'not a url']) assert.ok(!validRedirect(uri), uri);
  assert.equal((await registerClient(env, { redirect_uris: ['http://evil.example.com/cb'] })).response.status, 400);
  assert.equal((await registerClient(env, { redirect_uris: [] })).response.status, 400);
  const { response, client } = await registerClient(env);
  assert.equal(response.status, 201);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.equal(client.client_secret, undefined);
  const confidential = (await registerClient(env, { client_name: 'Bot', redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_post' })).client;
  assert.match(confidential.client_secret, /^[A-Za-z0-9_-]{43}$/);
});

test('Connecting signs in, asks for consent, and swaps a PKCE-checked code for tokens', async () => {
  const { sqlite, env } = setup();
  const { client } = await registerClient(env);
  const { verifier, challenge } = pkce();
  const query = authorizeQuery(client.client_id, challenge);

  // Not signed in: off to the sign-in page, which comes back here.
  const anonymous = await route(env, `/oauth/authorize?${query}`);
  assert.equal(anonymous.status, 303);
  const login = new URL(anonymous.headers.get('location'), origin);
  assert.equal(login.pathname, '/auth/login');
  assert.equal(login.searchParams.get('return_to'), `/oauth/authorize?${query}`);

  const cookie = await signIn(env);
  const consent = await route(env, `/oauth/authorize?${query}`, { headers: { cookie } });
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert.match(html, /Connect Claude\?/);
  assert.match(html, /value="write" checked/);
  assert.match(consent.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai/);

  // The consent form needs the page's own origin.
  const forged = await route(env, '/oauth/authorize', { method: 'POST', body: new URLSearchParams({ ...Object.fromEntries(query), decision: 'allow', access: 'write' }), headers: { origin: 'https://evil.example.com', host, cookie } });
  assert.equal(forged.status, 403);

  const back = await approve(env, cookie, client.client_id, challenge);
  assert.equal(back.origin + back.pathname, callback);
  assert.equal(back.searchParams.get('state'), 'xyz');
  assert.equal(back.searchParams.get('iss'), origin);
  const code = back.searchParams.get('code');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_codes WHERE code_hash = ?').get(code)?.n, 0, 'codes are stored hashed');

  const { status, body } = await exchange(env, client.client_id, code, verifier);
  assert.equal(status, 200);
  assert.equal(body.token_type, 'Bearer');
  assert.equal(body.scope, 'read write');
  assert.equal(body.expires_in, 3600);
  // A code works once.
  assert.equal((await exchange(env, client.client_id, code, verifier)).body.error, 'invalid_grant');

  const connection = await verifyBearer(bearer(body.access_token), env);
  assert.equal(connection.userId, 'owner');
  assert.equal(connection.canWrite, true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM auth_grants WHERE access_hash = ? OR refresh_hash = ?').get(body.access_token, body.refresh_token).n, 0, 'tokens are stored hashed');
});

test('A code needs the matching PKCE verifier, client and return address', async () => {
  const { env } = setup();
  const cookie = await signIn(env);
  const { client } = await registerClient(env);
  const other = (await registerClient(env, { client_name: 'Other', redirect_uris: [callback] })).client;
  for (const attempt of [
    (code, verifier) => exchange(env, client.client_id, code, verifier + 'x'),
    (code, verifier) => exchange(env, other.client_id, code, verifier),
    async (code, verifier) => { const r = await route(env, '/oauth/token', form({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: 'https://claude.ai/other' })); return { body: await r.json() }; },
  ]) {
    const { verifier, challenge } = pkce();
    const code = (await approve(env, cookie, client.client_id, challenge)).searchParams.get('code');
    assert.equal((await attempt(code, verifier)).body.error, 'invalid_grant');
  }
  // Without PKCE the request goes back to the assistant as an error.
  const noPkce = await route(env, `/oauth/authorize?${authorizeQuery(client.client_id, '', { code_challenge_method: 'plain' })}`, { headers: { cookie } });
  assert.equal(new URL(noPkce.headers.get('location')).searchParams.get('error'), 'invalid_request');
  // An unregistered return address is never redirected to.
  const stray = await route(env, `/oauth/authorize?${authorizeQuery(client.client_id, pkce().challenge, { redirect_uri: 'https://evil.example.com/cb' })}`, { headers: { cookie } });
  assert.equal(stray.status, 400);
  assert.equal(stray.headers.get('location'), null);
  // Cancelling tells the assistant so.
  const denied = await approve(env, cookie, client.client_id, pkce().challenge, 'write', 'deny');
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.equal(denied.searchParams.get('code'), null);
});

test('Refreshing rotates both tokens; the old ones stop working', async () => {
  const { env } = setup();
  const { client, tokens } = await connect(env);
  const refresh = async token => { const r = await route(env, '/oauth/token', form({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: token })); return r.json(); };
  const next = await refresh(tokens.refresh_token);
  assert.match(next.access_token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal(await verifyBearer(bearer(tokens.access_token), env), null);
  assert.ok(await verifyBearer(bearer(next.access_token), env));
  assert.equal((await refresh(tokens.refresh_token)).error, 'invalid_grant');
  assert.equal((await refresh(next.refresh_token)).token_type, 'Bearer');
});

test('A client with a secret keeps its refresh token, as Gemini expects', async () => {
  const { env } = setup();
  const cookie = await signIn(env);
  const { client } = await registerClient(env, { client_name: 'Gemini', redirect_uris: [callback], token_endpoint_auth_method: 'client_secret_post' });
  const { verifier, challenge } = pkce();
  const code = (await approve(env, cookie, client.client_id, challenge)).searchParams.get('code');
  const post = async fields => (await route(env, '/oauth/token', form({ client_id: client.client_id, client_secret: client.client_secret, ...fields }))).json();
  const tokens = await post({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback });
  const refresh = token => post({ grant_type: 'refresh_token', refresh_token: token });
  const next = await refresh(tokens.refresh_token);
  assert.equal(next.refresh_token, tokens.refresh_token);
  assert.notEqual(next.access_token, tokens.access_token);
  assert.equal(await verifyBearer(bearer(tokens.access_token), env), null);
  assert.ok(await verifyBearer(bearer(next.access_token), env));
  assert.ok(await verifyBearer(bearer((await refresh(tokens.refresh_token)).access_token), env));
  // Without its secret the refresh token is refused.
  const bare = await (await route(env, '/oauth/token', form({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }))).json();
  assert.equal(bare.error, 'invalid_client');
});

test('Changing the password, disconnecting, or revoking ends a connection', async () => {
  const { env } = setup();
  const { cookie, client, tokens } = await connect(env);
  assert.ok(await verifyBearer(bearer(tokens.access_token), env));
  assert.equal(await verifyBearer(bearer(tokens.access_token), { ...env, REMAIVO_PASSWORD: 'a new password' }), null);

  const page = await (await route(env, '/auth/connections', { headers: { cookie } })).text();
  assert.match(page, /Claude/);
  assert.match(page, /Read and make changes/);
  assert.match(page, new RegExp(`${origin}/mcp`));
  const grant = page.match(/name="grant" value="([^"]+)"/)[1];
  assert.equal((await route(env, '/auth/connections', { method: 'POST', body: new URLSearchParams({ grant }), headers: { origin: 'https://evil.example.com', host, cookie } })).status, 403);
  assert.equal((await route(env, '/auth/connections', { method: 'POST', body: new URLSearchParams({ grant }), headers: { origin, host, cookie } })).status, 303);
  assert.equal(await verifyBearer(bearer(tokens.access_token), env), null);
  assert.match(await (await route(env, '/auth/connections', { headers: { cookie } })).text(), /No assistants are connected/);

  const again = await connect(env);
  await route(env, '/oauth/revoke', form({ client_id: again.client.client_id, token: again.tokens.refresh_token }));
  assert.equal(await verifyBearer(bearer(again.tokens.access_token), env), null);
  assert.ok(client.client_id);
});

test('The MCP endpoint lists tools and calls the finance API as the connected profile', async () => {
  const { env } = setup();
  const { tokens } = await connect(env);
  const connection = await verifyBearer(bearer(tokens.access_token), env);
  const calls = [];
  const callApp = async request => {
    calls.push({ method: request.method, url: new URL(request.url), user: request.headers.get('x-remaivo-user-id'), body: request.method === 'POST' ? await request.json() : null });
    if (request.method === 'POST' && calls.at(-1).body.payload.amount === 0) return Response.json({ error: 'Description and amount are required.' }, { status: 400 });
    if (request.method === 'GET' && !new URL(request.url).searchParams.get('view')) return Response.json(snapshot);
    return Response.json({ today: '2026-12-10', accounts: [] });
  };
  const snapshot = {
    needsSetup: false, today: '2026-12-10', user: { userId: 'owner' },
    profile: { user_id: 'owner', currency: 'EUR', timezone: 'Europe/Athens', created_at: 'x' },
    accounts: [{ id: 'a1', user_id: 'owner', name: 'Bank', balance_cents: 1000, archived: 0 }, { id: 'a2', name: 'Old', archived: 1 }],
    categories: [{ id: 'c1', name: 'Food', archived: 0 }], tags: [{ id: 't1', name: 'Trip', archived: 0 }],
    transactions: [{ id: 'x1', amount_cents: 420 }], recurring: [{ id: 'r1' }], installmentPlans: [], installmentPayments: [],
    goals: [{ id: 'g1' }], goalEntries: [], investmentSnapshots: [{ id: 'i1' }],
    month: { start: '2026-12-01', spending: 420 },
    v3: {
      result: { start: '2026-12-01', end: '2027-01-01', available: 5000, buckets: [{ id: 'b1', name: 'Bills', target_cents: 3000, spent: 0, covers: ['c1'] }], allocationByTx: { x1: 'everyday' }, slices: [1, 2, 3] },
      occurrences: [
        { id: 'o1', title: 'Rent', due_date: '2026-12-15', amount_cents: 50000, status: 'upcoming', settlement_token: 'secret' },
        { id: 'o2', title: 'Insurance', due_date: '2027-02-01', amount_cents: 9000, status: 'upcoming' },
        { id: 'o3', title: 'Gym', due_date: '2026-12-02', amount_cents: 3000, status: 'paid' },
      ],
      events: [{ id: 'e1' }], trendTransactions: [{ id: 'x1' }],
    },
  };
  const rpc = async (message, conn = connection) => {
    const response = await handleMcp(new Request(origin + '/mcp', { method: 'POST', body: JSON.stringify(message), headers: { 'content-type': 'application/json' } }), conn, callApp);
    return response.status === 202 ? null : response.json();
  };

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'remaivo');
  assert.match(init.result.instructions, /cents/);
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

  const { tools } = (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result;
  assert.deepEqual(tools.map(t => t.name), ['get_overview', 'list_transactions', 'get_insights', 'get_accounts_report', 'list_archived', 'suggest_details', 'add_transaction', 'edit_transaction', 'delete_transaction', 'set_account_balance', 'run_action']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools.find(t => t.name === 'delete_transaction').annotations.destructiveHint, true);
  assert.ok(!tools.find(t => t.name === 'run_action').inputSchema.properties.action.enum.includes('restoreBackup'));

  const overview = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_overview', arguments: {} } });
  const compact = JSON.parse(overview.result.content[0].text);
  assert.equal(calls.at(-1).user, 'owner');
  assert.equal(calls.at(-1).url.pathname + calls.at(-1).url.search, '/api/finance');
  assert.deepEqual(compact.profile, { currency: 'EUR', timezone: 'Europe/Athens' });
  assert.deepEqual(compact.accounts, [{ id: 'a1', name: 'Bank', balance_cents: 1000, archived: 0 }], 'archived accounts and owner ids are left out');
  assert.deepEqual(compact.upcomingPayments.map(o => o.id), ['o1'], 'only unpaid payments due in the next two weeks');
  assert.equal(compact.upcomingPayments[0].settlement_token, undefined);
  assert.deepEqual(compact.spendingPlan.buckets, [{ id: 'b1', name: 'Bills', target_cents: 3000, spent: 0 }]);
  for (const key of ['activity', 'recurring', 'goals', 'investmentSnapshots', 'scheduledPayments']) assert.equal(compact[key], undefined, key);
  assert.equal(compact.spendingPlan.allocationByTx, undefined);
  assert.ok(!JSON.stringify(compact).includes('trendTransactions'));

  const fuller = JSON.parse((await rpc({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'get_overview', arguments: { include: ['activity', 'plans', 'spendingPlan'] } } })).result.content[0].text);
  assert.deepEqual(fuller.activity, [{ id: 'x1', amount_cents: 420 }]);
  assert.deepEqual(fuller.recurring, [{ id: 'r1' }]);
  assert.equal(fuller.scheduledPayments.length, 3);
  assert.deepEqual(fuller.spendingPlan.allocationByTx, { x1: 'everyday' });
  assert.equal(fuller.spendingPlan.slices, undefined);
  assert.equal(fuller.goals, undefined);
  snapshot.needsSetup = true;
  assert.equal(JSON.parse((await rpc({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'get_overview', arguments: {} } })).result.content[0].text).needsSetup, true);
  snapshot.needsSetup = false;

  await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_transactions', arguments: { from: '2026-12-01', to: '2026-12-10', search: 'coffee' } } });
  assert.equal(calls.at(-1).url.searchParams.get('view'), 'transactions');
  assert.equal(calls.at(-1).url.searchParams.get('search'), 'coffee');

  const added = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'add_transaction', arguments: { type: 'expense', amount: 4.2, description: 'Coffee', date: '2026-12-10', accountId: 'a1', categoryId: 'c1' } } });
  assert.equal(added.result.isError, false);
  assert.deepEqual(calls.at(-1).body, { action: 'addTransaction', payload: { type: 'expense', amount: 4.2, description: 'Coffee', date: '2026-12-10', accountId: 'a1', categoryId: 'c1' } });

  const refused = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'add_transaction', arguments: { type: 'expense', amount: 0, description: 'x', date: '2026-12-10', accountId: 'a1' } } });
  assert.equal(refused.result.isError, true);
  assert.equal(refused.result.content[0].text, 'Description and amount are required.');

  const other = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'run_action', arguments: { action: 'restoreBackup', payload: {} } } });
  assert.equal(other.result.isError, true);
  assert.equal(calls.at(-1).body.action, 'addTransaction', 'restoring a backup never reaches the app');
  await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'run_action', arguments: { action: 'addTag', payload: { name: 'Holiday' } } } });
  assert.deepEqual(calls.at(-1).body, { action: 'addTag', payload: { name: 'Holiday' } });

  assert.equal((await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await rpc({ jsonrpc: '2.0', id: 10, method: 'unknown/method' })).error.code, -32601);
  assert.equal((await handleMcp(new Request(origin + '/mcp'), connection, callApp)).status, 405);
});

test('suggest_details proposes details from past activity and flags possible duplicates', async () => {
  assert.deepEqual(merchantWords('LIDL HELLAS ATHINA 1234'), ['lidl']);
  assert.deepEqual(merchantWords('Καφέ Ωμέγα'), ['καφε', 'ωμεγα']);
  assert.deepEqual(merchantWords('BP 0042'), ['bp']);
  assert.deepEqual(merchantWords('Google Pay'), []);

  const history = [
    { id: 'x1', date: '2026-12-08', description: 'Lidl groceries', type: 'expense', amount_cents: 2340, account_id: 'bank', category_id: 'groceries', tag_ids: '["necessary"]' },
    { id: 'x2', date: '2026-11-20', description: 'Lidl', type: 'expense', amount_cents: 1810, account_id: 'bank', category_id: 'groceries', tag_ids: '["necessary"]' },
    { id: 'x3', date: '2026-10-02', description: 'Lidl snacks', type: 'expense', amount_cents: 450, account_id: 'cash', category_id: 'snacks', tag_ids: '["treat"]' },
    { id: 'x4', date: '2026-12-09', description: 'Fuel', type: 'expense', amount_cents: 2340, account_id: 'bank', category_id: 'fuel', tag_ids: '[]' },
  ];
  const reads = [];
  const callApp = async request => {
    const params = new URL(request.url).searchParams;
    reads.push(Object.fromEntries(params));
    assert.equal(params.get('view'), 'transactions');
    assert.equal(request.method, 'GET');
    const search = params.get('search');
    const items = history.filter(row => row.date >= params.get('from') && row.date <= params.get('to') && (!search || row.description.toLowerCase().includes(search)));
    return Response.json({ items, totalPages: 1, today: '2026-12-10' });
  };
  const connection = { userId: 'owner', email: 'owner', displayName: 'Me', avatar: null, canWrite: false };
  const call = async args => {
    const response = await handleMcp(new Request(origin + '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'suggest_details', arguments: args } }) }), connection, callApp);
    return (await response.json()).result;
  };

  const result = await call({ items: [{ merchant: 'LIDL HELLAS ATHINA', amount: 23.4, date: '2026-12-08' }, { merchant: 'Kiosk Nikos' }] });
  assert.equal(result.isError, false, 'reading tools work on a read-only connection');
  const [lidl, kiosk] = JSON.parse(result.content[0].text);
  assert.equal(lidl.matchedOn, 'lidl');
  assert.equal(lidl.pastMatches, 3);
  assert.deepEqual(lidl.suggestion, { type: 'expense', categoryId: 'groceries', tagIds: ['necessary'], accountId: 'bank', description: 'Lidl groceries' });
  assert.deepEqual(lidl.alternatives.categories.map(c => c.id), ['groceries', 'snacks']);
  assert.deepEqual(lidl.possibleDuplicates.map(d => d.id), ['x1', 'x4'], 'same amount within three days, whatever the merchant');
  assert.equal(kiosk.suggestion, null);
  assert.equal(kiosk.pastMatches, 0);
  assert.match(kiosk.note, /No past activity/);
  assert.deepEqual(kiosk.possibleDuplicates, [], 'no amount or date, no duplicate check');
  assert.ok(reads.every(r => r.from && r.to), 'every search names its date range');

  assert.equal((await call({ items: [] })).isError, true);
});

test('A read-only connection sees and runs only the reading tools', async () => {
  const { env } = setup();
  const { tokens } = await connect(env, 'read');
  assert.equal(tokens.scope, 'read');
  const connection = await verifyBearer(bearer(tokens.access_token), env);
  assert.equal(connection.canWrite, false);
  let posted = false;
  const callApp = async request => { if (request.method === 'POST') posted = true; return Response.json({}); };
  const rpc = async message => (await handleMcp(new Request(origin + '/mcp', { method: 'POST', body: JSON.stringify(message) }), connection, callApp)).json();
  const { tools } = (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result;
  assert.ok(tools.every(t => t.annotations.readOnlyHint));
  const write = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_transaction', arguments: { transactionId: 't1' } } });
  assert.equal(write.result.isError, true);
  assert.equal(posted, false);
});

test('Assistant endpoints are rate limited with sign-in and finance traffic', () => {
  assert.equal(rateLimitGroup('/mcp'), 'finance');
  assert.equal(rateLimitGroup('/oauth/token'), 'login');
  assert.equal(rateLimitGroup('/oauth/authorize'), 'login');
  assert.equal(rateLimitGroup('/auth/connections'), 'page');
});
