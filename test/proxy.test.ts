import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { parseConfig } from '../src/config.ts';
import { createUnderstub } from '../src/proxy.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

type Failure = 'none' | 'hang' | 'reset' | 'truncate' | number;

const listen = (s: http.Server) =>
  new Promise<string>((ok) => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

async function setup(service: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const state = { failure: 'none' as Failure, hits: 0, last: undefined as http.IncomingMessage | undefined };
  const upstream = http.createServer(async (req, res) => {
    state.hits++;
    state.last = req;
    let sent = '';
    for await (const c of req) sent += c;
    const json = (status: number, body: unknown, headers = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    if (state.failure === 'hang') return;
    if (state.failure === 'reset') return void req.socket.destroy();
    if (state.failure === 'truncate') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
      res.write('{"id":');
      return void setTimeout(() => req.socket.destroy(), 20);
    }
    if (typeof state.failure === 'number') return void json(state.failure, { error: 'upstream' });

    const url = new URL(req.url!, 'http://x');
    const order = /^\/api\/orders\/(\d+)$/.exec(url.pathname)?.[1];
    if (req.method === 'POST') {
      const body = JSON.parse(sent);
      return void json(201, { id: 5000 + state.hits, name: body.name, createdAt: '2026-12-01T10:00:00Z' });
    }
    if (req.method === 'DELETE') return void res.writeHead(204).end();
    if (order) return void json(200, { id: Number(order), status: 'shipped', total: 19.95 });
    if (url.pathname === '/api/orders') return void json(200, [{ id: 1, status: 'shipped' }, { id: 2, status: 'pending' }]);
    if (url.pathname === '/api/session') {
      return void json(200, { accessToken: 'super-secret-1', nextPageToken: 'abc', note: 'Bearer abcdefghijkl' }, { 'set-cookie': 'sid=cookie-secret; Domain=x.com; Path=/' });
    }
    if (url.pathname === '/api/gzip') {
      return void res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }).end(gzipSync('{"zipped":true}'));
    }
    if (url.pathname === '/api/text') return void res.writeHead(200, { 'content-type': 'text/plain' }).end('plain');
    if (url.pathname === '/api/move') return void res.writeHead(302, { location: `http://${req.headers.host}/api/orders`, 'content-length': 0 }).end();
    json(404, { error: 'not found' });
  });
  const target = await listen(upstream);
  cleanup.push(() => (upstream.closeAllConnections(), new Promise((r) => upstream.close(r))));

  const dataDir = mkdtempSync(join(tmpdir(), 'understub-test-'));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const start = async () => {
    const app = createUnderstub(parseConfig({
      dataDir, ...extra,
      services: { shop: { target: `${target}/api`, timeout: '200ms', retryEvery: '100ms', ...service } },
    }, dataDir), () => {});
    const base = await listen(app.server);
    cleanup.push(() => app.close());
    const call = async (path: string, init: RequestInit = {}) => {
      const r = await fetch(base + path, { redirect: 'manual', ...init });
      const text = await r.text();
      let body: any = text;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, source: r.headers.get('x-understub-source'), headers: r.headers, body };
    };
    return { app, call };
  };
  return { state, dataDir, start, ...(await start()) };
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

for (const failure of ['hang', 'reset', 'truncate', 502, 503, 504] as Failure[]) {
  test(`replays the recording when the service fails with: ${failure}`, async () => {
    const { state, call } = await setup();
    const live = await call('/shop/orders/42');
    assert.equal(live.source, 'live');
    state.failure = failure;
    const mocked = await call('/shop/orders/42');
    assert.equal(mocked.source, 'recording');
    assert.equal(mocked.status, 200);
    assert.deepEqual(mocked.body, live.body);
  });
}

test('passes real errors through instead of hiding them', async () => {
  const { state, call } = await setup();
  await call('/shop/orders/42');
  for (const status of [400, 401, 404, 429, 500]) {
    state.failure = status;
    const r = await call('/shop/orders/42');
    assert.deepEqual([r.status, r.source], [status, 'live']);
  }
});

test('stops calling a dead service, then returns to live once it recovers', async () => {
  const { state, call } = await setup();
  await call('/shop/orders/42');
  state.failure = 503;
  for (let i = 0; i < 3; i++) await call('/shop/orders/42');
  const hits = state.hits;
  for (let i = 0; i < 5; i++) assert.equal((await call('/shop/orders/42')).source, 'recording');
  assert.equal(state.hits, hits, 'no calls during the outage');
  state.failure = 'none';
  await sleep(120);
  assert.equal((await call('/shop/orders/42')).source, 'live');
});

test('invents consistent data for an ID it has never seen', async () => {
  const { state, call } = await setup();
  await call('/shop/orders/42');
  await call('/shop/orders/43');
  state.failure = 503;
  const a = await call('/shop/orders/777');
  assert.equal(a.source, 'synthetic');
  assert.equal(a.body.id, 777);
  assert.equal(a.body.status, 'shipped');
  assert.equal(typeof a.body.total, 'number');
  assert.deepEqual((await call('/shop/orders/777')).body, a.body);
});

test('says so when nothing is known, and does not reuse a neighbouring shape', async () => {
  const { state, call } = await setup();
  await call('/shop/orders/42');
  state.failure = 'reset';
  const r = await call('/shop/orders/export');
  assert.deepEqual([r.status, r.source], [502, 'none']);
  state.failure = 503;
  const own = await call('/shop/orders/export');
  assert.deepEqual([own.status, own.source], [503, 'live'], 'the original error is kept');
});

test('fakes writes during an outage and reflects what was sent', async () => {
  const { state, call } = await setup();
  await call('/shop/items', post({ name: 'first' }));
  await call('/shop/orders/42', { method: 'DELETE' });
  state.failure = 503;
  const r = await call('/shop/items', post({ name: 'second' }));
  assert.deepEqual([r.status, r.source, r.body.name], [201, 'synthetic', 'second']);
  assert.ok(Number.isInteger(r.body.id));
  const del = await call('/shop/orders/99', { method: 'DELETE' });
  assert.deepEqual([del.status, del.source, del.body], [204, 'synthetic', '']);
});

test('never writes secrets to disk, but passes them through live', async () => {
  const { app, dataDir, call } = await setup();
  const r = await call('/shop/session?api_key=query-secret&page=2', { headers: { authorization: 'Bearer header-secret', cookie: 'a=client-cookie' } });
  assert.equal(r.body.accessToken, 'super-secret-1');
  assert.match(r.headers.get('set-cookie')!, /^sid=cookie-secret; Path=\/$/);
  await app.close();
  const files = readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  const all = files.map((f) => f.name + readFileSync(join(f.parentPath, f.name), 'utf8')).join('\n');
  assert.equal(files.length, 2);
  assert.doesNotMatch(all, /secret-1|cookie-secret|query-secret|header-secret|client-cookie|abcdefghijkl/);
  assert.match(all, /"nextPageToken": "abc"/);
});

test('remembers recordings and shapes after a restart', async () => {
  const { app, state, call, start } = await setup();
  await call('/shop/orders/42');
  await app.close();
  cleanup.splice(cleanup.length - 1, 1);
  state.failure = 503;
  const next = await start();
  assert.equal((await next.call('/shop/orders/42')).source, 'recording');
  assert.equal((await next.call('/shop/orders/43')).body.id, 43);
});

test('handles gzip, plain text, query order, redirects and base paths', async () => {
  const { state, call } = await setup();
  assert.deepEqual((await call('/shop/gzip?a=1&b=2')).body, { zipped: true });
  assert.equal((await call('/shop/text')).body, 'plain');
  assert.equal((await call('/shop/move')).headers.get('location'), '/shop/orders');
  state.failure = 503;
  const r = await call('/shop/gzip?b=2&a=1');
  assert.deepEqual([r.source, r.body], ['recording', { zipped: true }]);
});

test('separates recordings by the configured vary headers', async () => {
  const { state, call } = await setup({ vary: ['X-Tenant'] });
  await call('/shop/orders', { headers: { 'x-tenant': 'a' } });
  state.failure = 503;
  assert.equal((await call('/shop/orders', { headers: { 'x-tenant': 'a' } })).source, 'recording');
  assert.equal((await call('/shop/orders', { headers: { 'x-tenant': 'b' } })).source, 'synthetic');
});

test('live mode never mocks', async () => {
  const { state, call } = await setup({ mode: 'live' });
  await call('/shop/orders/42');
  state.failure = 503;
  for (let i = 0; i < 5; i++) assert.deepEqual((({ status, source }) => [status, source])(await call('/shop/orders/42')), [503, 'live']);
});

test('answers CORS for localhost and configured origins only', async () => {
  const { state, call } = await setup({}, { cors: ['https://app.example.com'] });
  await call('/shop/orders');
  state.failure = 503;
  for (const [origin, ok] of [['http://localhost:5173', true], ['https://app.example.com', true], ['https://evil.com', false], ['http://localhost.evil.com', false]] as const) {
    const r = await call('/shop/orders', { headers: { origin } });
    assert.equal(r.headers.get('access-control-allow-origin'), ok ? origin : null);
  }
  const pre = await call('/shop/orders', { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-a' } });
  assert.deepEqual([pre.status, pre.headers.get('access-control-allow-headers')], [204, 'x-a']);
});

test('a client that disconnects does not count as an outage', async () => {
  const { state, call, app } = await setup({ timeout: '5s', failures: 1 });
  state.failure = 'hang';
  await assert.rejects(call('/shop/orders', { signal: AbortSignal.timeout(50) }));
  await sleep(50);
  assert.equal((app.status() as any).services[0].serving, 'live');
});

test('rejects oversized bodies and evicts old recordings', async () => {
  const { call, app } = await setup({}, { maxBodyBytes: 200, maxRecordings: 2 });
  assert.equal((await call('/shop/items', post({ name: 'x'.repeat(500) }))).status, 413);
  for (const id of [1, 2, 3]) await call(`/shop/orders/${id}`);
  assert.equal((app.status() as any).services[0].recordings, 2);
});

test('mocks an unfinished backend from OpenAPI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'understub-spec-'));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'spec.yaml'), readFileSync(join(import.meta.dirname, '../demo/invoices.yaml')));
  const { call, state } = await setup({ mode: 'mock', target: undefined, openapi: join(dir, 'spec.yaml') });
  const list = await call('/shop/invoices');
  assert.ok(list.body.length >= 3);
  assert.equal(new Set(list.body.map((x: any) => x.id)).size, list.body.length);
  assert.equal((await call('/shop/invoices?limit=1')).body.length, 1);
  const one = await call(`/shop/invoices/${list.body[0].id}`);
  assert.deepEqual(one.body, list.body[0], 'the detail page matches the list');
  assert.match(one.body.customer.email, /@/);
  assert.ok(['draft', 'sent', 'paid'].includes(one.body.status));
  const made = await call('/shop/invoices', post({ amount: 12.5, status: 'draft' }));
  assert.deepEqual([made.status, made.body.amount, made.body.status], [201, 12.5, 'draft']);
  assert.equal((await call('/shop/nope')).status, 502);
  assert.equal(state.hits, 0);
});
