import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseConfig } from '../src/config.ts';
import { compareToSchema, compareToShape, optionalFields, optionalInSchema } from '../src/drift.ts';
import { direct, findUncovered, patternsNeeded, scenariosFrom, throughUnderstub, writeScenarios } from '../src/failstage.ts';
import { createServices } from '../src/recorder.ts';
import { createScrubber } from '../src/scrub.ts';
import { emptyShape, observe } from '../src/shape.ts';
import { importHar, pull } from '../src/share.ts';
import type { Json } from '../src/util.ts';
import { cleanup, post, setup } from './setup.ts';

const send = (method: string, body?: unknown): RequestInit => ({ ...post(body), method, ...(body === undefined && { body: undefined }) });
const statusOf = (app: { status(): object }) => app.status() as any;
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'understub-test-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('mocked writes show up in later reads until the service is back', async () => {
  const { state, call, app } = await setup();
  await call('/shop/orders');
  await call('/shop/orders/1');
  await call('/shop/orders', post({ name: 'first' }));
  state.failure = 503;

  const a = await call('/shop/orders', post({ name: 'new', status: 'draft' }));
  const b = await call('/shop/orders', post({ name: 'new', status: 'draft' }));
  assert.equal(a.status, 201);
  assert.notEqual(a.body.id, b.body.id, 'the same request twice makes two orders');
  let list = await call('/shop/orders');
  assert.deepEqual(list.body.map((o: any) => o.id), [b.body.id, a.body.id, 1, 2]);
  assert.equal(list.headers.get('x-understub-remembered'), 'true');
  assert.equal((await call(`/shop/orders/${a.body.id}`)).body.name, 'new');
  assert.equal((await call('/shop/orders?limit=1')).body.length, 1);

  await call('/shop/orders/2', { method: 'DELETE' });
  assert.equal(statusOf(app).services[0].remembered, 2, 'an unknown kind of write is not pretended to work');
  state.failure = 'none';
  await sleep(110);
  await call('/shop/orders/1', { method: 'DELETE' });
  await call('/shop/orders/1', send('POST', { name: 'x' }));
  state.failure = 503;
  await call('/shop/orders/2', { method: 'DELETE' });
  list = await call('/shop/orders');
  assert.deepEqual(list.body.map((o: any) => o.id), [1], 'live data ended the first set of changes');
  const gone = await call('/shop/orders/2');
  assert.deepEqual([gone.status, gone.body], [404, { error: 'Not found' }]);
  state.failure = 'none';
  await sleep(110);
  assert.equal((await call('/shop/orders/2')).source, 'live');
  assert.equal(statusOf(app).services[0].remembered, 0);
});

test('mocked updates keep the other fields, in the item and in lists', async () => {
  const dir = tempDir();
  const item = { type: 'object', required: ['id', 'name', 'total'], properties: { id: { type: 'integer' }, name: { type: 'string' }, total: { type: 'number' } } };
  const ok = (schema: object) => ({ responses: { 200: { description: '', content: { 'application/json': { schema } } } } });
  const page = { type: 'object', properties: { items: { type: 'array', minItems: 3, maxItems: 3, items: item }, total: { type: 'integer', minimum: 3, maximum: 3 } } };
  writeFileSync(join(dir, 's.json'), JSON.stringify({ openapi: '3.1.0', paths: { '/things': { get: ok(page), post: ok(item) }, '/things/{id}': { get: ok(item), patch: ok(item), delete: { responses: { 204: { description: '' } } } } } }));
  const { call } = await setup({ mode: 'mock', target: undefined, openapi: join(dir, 's.json'), vary: ['x-tenant'] });
  const before = (await call('/shop/things')).body;
  const { id, total } = before.items[1];
  const patched = await call(`/shop/things/${id}`, send('PATCH', { name: 'renamed', id: 5 }));
  assert.deepEqual([patched.body.name, patched.body.id], ['renamed', id]);
  const after = (await call('/shop/things')).body;
  assert.deepEqual(after.items[1], { id, name: 'renamed', total });
  assert.deepEqual((await call(`/shop/things/${id}`)).body, { id, name: 'renamed', total });
  assert.equal((await call('/shop/things', { headers: { 'x-tenant': 'b' } })).body.items.some((x: any) => x.name === 'renamed'), false, 'tenants are separate');
  await call('/shop/things', post({ name: 'added' }));
  await call(`/shop/things/${id}`, { method: 'DELETE' });
  const last = (await call('/shop/things')).body;
  assert.deepEqual([last.items.length, last.total, last.items[0].name], [3, 3, 'added']);
  assert.equal((await call('/shop/things?name=other')).body.items[0].name === 'added', false, 'filters apply');
});

test('writes: fake remembers nothing', async () => {
  const { state, call } = await setup({ writes: 'fake' });
  await call('/shop/orders');
  await call('/shop/orders', post({ name: 'a' }));
  state.failure = 503;
  await call('/shop/orders', post({ name: 'b' }));
  assert.equal((await call('/shop/orders')).body.length, 2);
});

test('notices when a live API changes, once, and without storing values', async () => {
  const { state, call, app, dataDir } = await setup();
  for (let i = 1; i <= 6; i++) await call(`/shop/orders/${i}`);
  assert.deepEqual(statusOf(app).changes, []);
  state.order = { total: 'secret-value', status: undefined, extra: 1 };
  await call('/shop/orders/7');
  await call('/shop/orders/8');
  const { changes } = statusOf(app);
  assert.deepEqual(changes.map((c: any) => `${c.kind} ${c.path}`).sort(), ['missing status', 'new extra', 'type total']);
  assert.equal(changes[0].endpoint, 'GET /orders/{orderId}');
  await app.close();
  assert.doesNotMatch(readFileSync(join(dataDir, 'changes.json'), 'utf8'), /secret-value/);
});

test('drift rules', () => {
  const learn = (...all: Json[]) => {
    const s = emptyShape();
    for (const x of all) observe(s, x);
    return s;
  };
  const base = learn(...Array.from({ length: 5 }, (_, i) => ({ id: i, list: [{ a: 1 }, { a: 2 }], ...(i % 2 && { sometimes: null }) })));
  assert.deepEqual(compareToShape(base, { id: 9, list: [] }), []);
  assert.deepEqual(compareToShape(base, { id: null, list: [{ a: 'x' }, { a: 'y' }] }).map((d) => `${d.kind} ${d.path}`), ['null id', 'type list[].a']);
  assert.deepEqual(compareToShape(learn({ a: 1 }), { b: 1 }), [], 'one sample proves nothing');
  assert.deepEqual(optionalFields(base), ['sometimes']);

  const doc = { defs: { P: { type: 'object', required: ['n'], properties: { n: { type: 'integer' }, p: { oneOf: [{ $ref: '#/defs/P' }, { type: 'null' }] } } } } };
  const check = (v: Json) => compareToSchema({ $ref: '#/defs/P' }, v, doc).map((d) => `${d.kind} ${d.path}`);
  assert.deepEqual(check({ n: 1, p: { n: 2, p: null } }), []);
  assert.deepEqual(check({ n: 1.5 }), ['type n']);
  assert.deepEqual(check({ n: 1, p: {} }), ['missing p.n']);
  assert.deepEqual(optionalInSchema({ type: 'array', items: { $ref: '#/defs/P' } }, doc), ['*.p']);
  assert.deepEqual(optionalInSchema({ type: 'object', properties: { a: { type: 'string' } } }, doc), [], 'no required list says nothing');
});

test('only this machine, or whoever has the token, can switch modes', async () => {
  const open = await setup();
  const mode = (value: string, headers = {}) => ({ ...post({ service: 'shop', mode: value }), headers: { 'content-type': 'application/json', ...headers } });
  await open.call('/shop/orders');
  assert.equal((await open.call('/__understub/mode', mode('mock', { origin: 'https://evil.com' }))).status, 403);
  assert.equal((await open.call('/__understub/mode', mode('mock', { origin: 'http://localhost.evil.com' }))).status, 403);
  assert.equal((await open.call('/__understub/mode', mode('auto', { origin: 'http://localhost:9999' }))).status, 200, 'the widget in a local app');
  assert.equal((await open.call('/__understub/export', { headers: { origin: 'http://localhost:9999' } })).status, 403);
  assert.equal((await open.call('/__understub/mode', mode('mock', { origin: open.base }))).status, 200);
  assert.equal((await open.call('/shop/orders')).source, 'recording');
  assert.equal((await open.call('/__understub/mode', mode('nonsense'))).status, 400);
  await open.call('/__understub/mode', mode('live'));
  open.state.failure = 503;
  assert.deepEqual([(await open.call('/shop/orders')).status], [503]);

  const locked = await setup({}, { token: 'a-long-enough-token' });
  assert.equal((await locked.call('/__understub/mode', mode('mock'))).status, 403);
  assert.equal((await locked.call('/__understub/export')).status, 403);
  assert.equal((await locked.call('/__understub/mode', mode('mock', { authorization: 'Bearer wrong' }))).status, 403);
  assert.equal((await locked.call('/__understub/mode', mode('mock', { authorization: 'Bearer a-long-enough-token' }))).status, 200);
  assert.deepEqual([(await locked.call('/__understub/status')).body.canControl], [false]);

  const wild = await setup({}, { cors: ['*'] });
  assert.equal((await wild.call('/__understub/mode', mode('mock', { origin: 'https://evil.com' }))).status, 403, 'a wildcard is for reading only');
  const widget = await wild.call('/__understub/widget.js');
  assert.match(widget.headers.get('content-type')!, /javascript/);
  new Function(widget.body); // throws if the script has a syntax error

  const shared = await setup({}, { host: '0.0.0.0' });
  assert.equal((await shared.call('/__understub/mode', mode('mock'))).status, 403, 'a shared host needs a token');
  const page = await shared.call('/__understub/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
});

test('pull copies recordings and shapes, and keeps what is newer here', async () => {
  const from = await setup({}, { token: 'a-long-enough-token' });
  for (const id of [1, 2, 3]) await from.call(`/shop/orders/${id}`);
  const config = parseConfig({ services: { shop: { mode: 'mock' } } }, tempDir());
  const services = createServices(config);
  await assert.rejects(pull(from.base, undefined, services, createScrubber()), /token/);
  assert.deepEqual(await pull(from.base, 'a-long-enough-token', services, createScrubber()), { recordings: 3, endpoints: 1, skipped: {} });
  assert.equal(services[0]!.store.learned('GET', '/orders/99')?.links.id, '99');
  assert.deepEqual(await pull(`${from.base}/`, 'a-long-enough-token', services, createScrubber()), { recordings: 0, endpoints: 0, skipped: { 'already up to date': 3 } });
});

test('imports a HAR file, which then stands in for the service', async () => {
  const { state, dataDir, target, app, start } = await setup();
  await app.close();
  const entry = (path: string, body: unknown, extra: any = {}) => ({
    startedDateTime: '2026-12-01T10:00:00.000Z',
    request: { method: 'GET', url: target + path, headers: [{ name: 'Authorization', value: 'Bearer header-secret' }], ...extra.request },
    response: { status: 200, headers: [{ name: 'Content-Type', value: 'application/json' }], content: { mimeType: 'application/json', text: typeof body === 'string' ? body : JSON.stringify(body) }, ...extra.response },
  });
  const har = JSON.stringify({ log: { entries: [
    entry('/api/orders/5?b=1&a=2', { id: 5, from: 'har', accessToken: 'body-secret' }),
    entry('/api/zipped', Buffer.from('{"ok":1}').toString('base64'), { response: { content: { mimeType: 'application/json', encoding: 'base64', text: Buffer.from('{"ok":1}').toString('base64') } } }),
    entry('/api/page', '<html>', { response: { headers: [], content: { mimeType: 'text/html', text: '<html>' } } }),
    entry('/api/broken', {}, { response: { status: 500 } }),
    entry('/other', {}),
    { request: { url: 'https://elsewhere.com/x' } },
  ] } });
  const config = parseConfig({ dataDir, services: { shop: { target: `${target}/api` } } }, dataDir);
  const services = createServices(config);
  const tally = importHar(`\uFEFF${har}`, config, services, createScrubber());
  assert.deepEqual(tally, { recordings: 2, endpoints: 2, skipped: { 'not JSON': 1, 'not a successful API call': 1, 'not one of the configured services': 2 } });
  assert.equal(importHar(har, config, services, createScrubber()).recordings, 2);
  services[0]!.store.flush();
  assert.throws(() => importHar('{}', config, services, createScrubber()), /not a HAR/);

  state.failure = 503;
  const { call } = await start();
  const r = await call('/shop/orders/5?a=2&b=1');
  assert.deepEqual([r.source, r.body], ['recording', { id: 5, from: 'har', accessToken: '[redacted]' }]);
  assert.equal((await call('/shop/orders/6')).body.id, 6);
});

test('real outages become Failstage scenarios with stable names', async () => {
  const { app, state, call, dataDir, target } = await setup();
  await call('/shop/orders/1');
  state.failure = 503;
  await call('/shop/orders/1');
  await call('/shop/orders/2');
  state.failure = 'none';
  await call('/shop/orders');
  state.failure = 503;
  await call('/shop/orders');
  const { outages } = statusOf(app);
  assert.equal(outages.length, 1, 'coming and going counts as one outage');
  const config = parseConfig({ dataDir, services: { shop: { target: `${target}/api` } } }, dataDir);
  const services = createServices(config);
  const found = scenariosFrom([...outages, { service: 'shop', reason: 'timeout after 200ms', endpoints: ['POST /orders'], startedAt: '', endedAt: null }], services, throughUnderstub('http://localhost:4010'));
  assert.deepEqual(found, [
    { name: 'Real outage: shop answers with HTTP 503', targets: ['GET http://localhost:4010/shop/orders/:id', 'GET http://localhost:4010/shop/orders'], fault: { type: 'http', status: 503 } },
    { name: 'Real outage: shop stops answering', targets: ['POST http://localhost:4010/shop/orders'], fault: 'hang' },
  ]);
  assert.equal(scenariosFrom(outages, services, direct)[0]!.targets[1], `GET ${target}/api/orders`);

  const file = join(tempDir(), 'failstage.json');
  writeFileSync(file, JSON.stringify({ server: 'https://f.example.com', scenarios: [{ name: 'Mine', targets: ['https://a.com'] }, { name: found[0]!.name, targets: [found[0]!.targets[0]], mustPass: true }] }));
  assert.deepEqual(writeScenarios(file, found), { added: 1, updated: 1 });
  assert.deepEqual(writeScenarios(file, found), { added: 0, updated: 0 });
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.server, 'https://f.example.com');
  assert.deepEqual([saved.scenarios[1].mustPass, saved.scenarios[1].targets.length], [true, 2]);
});

test('coverage finds endpoints without a stand-in', () => {
  const config = parseConfig({ services: { shop: { target: 'https://api.example.com/v1' } } }, tempDir());
  const services = createServices(config);
  const { store } = services[0]!;
  store.save('0'.repeat(24), { recordedAt: '', method: 'GET', path: '/orders/ORD-1042', query: '', status: 200, headers: {} });
  store.learn('GET', '/orders/ORD-1042', 200, { id: 1 });
  const e = (method: string, origin: string, path: string, score: number) => ({ method, origin, path, score, calls: 1, routes: [{ route: '/' }] });
  const result = findUncovered([
    e('GET', 'https://api.example.com', '/v1/orders/:id', 90), e('GET', 'http://localhost:4010', '/shop/orders/ORD-1', 80),
    e('POST', 'https://api.example.com', '/v1/orders', 20), e('GET', 'https://cdn.example.com', '/x', 30),
  ], services, 'http://localhost:4010');
  assert.equal(result.covered, 2);
  assert.deepEqual(result.uncovered.map((u) => [u.endpoint, u.service]), [['GET https://cdn.example.com/x', null], ['POST https://api.example.com/v1/orders', 'shop']]);
  assert.deepEqual(patternsNeeded(services, throughUnderstub('http://localhost:4010')), ['/shop/orders/:id']);
});

test('tells Failstage which fields are optional, when asked to', async () => {
  const { state, call } = await setup({}, { optionalHints: true });
  await call('/shop/orders/1');
  state.order = { note: null };
  await call('/shop/orders/2');
  const live = await call('/shop/orders/2', { headers: { origin: 'http://localhost:5173' } });
  assert.equal(live.headers.get('x-understub-optional'), 'note');
  assert.match(live.headers.get('access-control-expose-headers')!, /x-understub-optional/);
  state.failure = 503;
  assert.equal((await call('/shop/orders/2')).headers.get('x-understub-optional'), 'note');
});

test('works on a local address that shares login cookies with staging', async () => {
  const origin = 'https://local.x.com';
  const { base } = await setup({}, { cors: [origin] });
  const { port } = new URL(base);
  // fetch does not allow setting Host.
  const ask = (host: string, path: string, method = 'GET', body = '', from = origin) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      http.request({ host: '127.0.0.1', port, path, method, headers: { host, origin: from, 'content-type': 'application/json' } }, (r) => resolve(r.resume()))
        .on('error', reject).end(body);
    });
  const cookie = async (host: string) => (await ask(host, '/shop/session')).headers['set-cookie']?.[0];
  assert.equal(await cookie(`local.x.com:${port}`), 'sid=cookie-secret; Domain=x.com; Path=/');
  assert.equal(await cookie('notx.com'), 'sid=cookie-secret; Path=/');

  const mode = JSON.stringify({ service: 'shop', mode: 'mock' });
  assert.equal((await ask('local.x.com', '/__understub/mode', 'POST', mode)).statusCode, 200);
  assert.equal((await ask('evil.com', '/__understub/mode', 'POST', mode, 'https://evil.com')).statusCode, 403);
  assert.equal((await ask('local.x.com', '/__understub/mode', 'POST', mode, 'https://evil.com')).statusCode, 403);
});

test('a stop lets running requests finish, and does not wait for idle connections', async () => {
  const { app, call, state } = await setup({ timeout: '2s' });
  await call('/shop/orders/1');
  state.delay = 400;
  const running = call('/shop/orders/2');
  await sleep(100);
  const began = Date.now();
  await app.close(5000);
  assert.ok(Date.now() - began < 1500);
  assert.deepEqual([(await running).status, (await running).source], [200, 'live']);
});

test('requests go to the service on the same domain as the page', async () => {
  const seen: string[] = [];
  let down = false;
  const service = http.createServer((q, r) => {
    seen.push(String(q.headers.host).replace(/:.*/, ''));
    if (down) return void r.writeHead(503).end();
    r.writeHead(200, { 'content-type': 'application/json', link: `<http://${q.headers.host}/api/next>; rel="next"`, 'set-cookie': `sid=1; Domain=${String(q.headers.host).replace(/^[^.]+\.|:.*/g, '')}` }).end('{"id":1}');
  });
  await new Promise<void>((ok) => service.listen(0, '127.0.0.1', ok));
  cleanup.push(() => void service.close(() => {}), () => service.closeAllConnections());
  // Names under localhost always lead to this machine.
  const target = `http://orders.{tld}:${(service.address() as AddressInfo).port}/api`;
  const { base } = await setup({ target, failures: 1 }, { tlds: ['dk.localhost', 'se.localhost', 'co.uk.localhost', 'uk.localhost'], cors: ['https://local.{tld}'] });
  const ask = (headers: Record<string, string>) =>
    new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: new URL(base).port, path: '/shop/x', headers }, (r) => resolve(r.resume().headers)).on('error', reject);
    });
  const se = await ask({ host: 'local.se.localhost', origin: 'https://local.se.localhost' });
  assert.equal(se['access-control-allow-origin'], 'https://local.se.localhost');
  assert.equal(se['set-cookie']![0], 'sid=1; Domain=se.localhost');
  await ask({ host: 'localhost', origin: 'https://local.co.uk.localhost' });
  await ask({ host: 'understub', 'x-forwarded-host': 'www.uk.localhost' });
  await ask({ host: 'localhost', referer: 'https://local.se.localhost/cart' });
  await ask({ host: 'local.evil.com', origin: 'https://evil.com' });
  assert.deepEqual(seen, ['orders.se.localhost', 'orders.co.uk.localhost', 'orders.uk.localhost', 'orders.se.localhost', 'orders.dk.localhost']);

  down = true;
  const dk = await ask({ host: 'local.dk.localhost' });
  assert.deepEqual([dk['x-understub-source'], dk.link], ['recording', '</shop/next>; rel="next"'], 'countries share recordings');
  assert.throws(() => parseConfig({ services: { a: { target: 'https://a.{tld}' } } }, '/'), /list the possible values/);
});

test('countries can have their own recordings, also from a HAR file', async () => {
  const { app, dataDir, start } = await setup();
  await app.close();
  const service = { target: 'https://api.x.{tld}', vary: ['{tld}'] };
  const config = parseConfig({ dataDir, tlds: ['dk', 'se'], services: { shop: service } }, dataDir);
  const entry = (url: string, id: number, origin: string) => ({
    startedDateTime: '2026-12-01T10:00:00.000Z',
    request: { method: 'GET', url, headers: [{ name: 'Origin', value: origin }] },
    response: { status: 200, headers: [], content: { mimeType: 'application/json', text: JSON.stringify({ id }) } },
  });
  const services = createServices(config);
  importHar(JSON.stringify({ log: { entries: [
    entry('https://api.x.dk/a', 1, 'https://local.x.dk'), entry('https://api.x.se/a', 2, 'https://local.x.dk'),
    entry('http://localhost:4010/shop/b', 3, 'https://local.x.se'),
  ] } }), config, services, createScrubber());
  services[0]!.store.flush();

  const { call } = await start({ ...service, mode: 'mock' }, { tlds: ['dk', 'se'] });
  const get = async (path: string, tld: string) => (({ source, body }) => [source, body.id])(await call(path, { headers: { origin: `https://local.x.${tld}` } }));
  assert.deepEqual(await get('/shop/a', 'dk'), ['recording', 1]);
  assert.deepEqual(await get('/shop/a', 'se'), ['recording', 2]);
  assert.deepEqual(await get('/shop/b', 'se'), ['recording', 3]);
  assert.equal((await get('/shop/b', 'dk'))[0], 'synthetic');
});

test('explains mistakes in vary', () => {
  const vary = (v: unknown) => () => parseConfig({ services: { a: { target: 'https://a.com', vary: v } } }, '/');
  assert.throws(vary(['{tld}']), /needs a target with/);
  assert.throws(vary([{ '{tld}': null }]), /expected header names/);
  assert.throws(vary([{ tld: null }]), /in quotes/);
  assert.throws(vary([{ header: 'authorization' }]), /at least one claim/);
  assert.throws(vary([{ header: 'authorization', claim: 'sub' }]), /unknown setting "claim"/);
});

test('pull rebuilds learned examples with the local redaction rules', async () => {
  const from = await setup({}, { token: 'a-long-enough-token' });
  from.state.order = { memo: 'private sample' };
  await from.call('/shop/orders/1?memo=private');
  const services = createServices(parseConfig({ services: { shop: { mode: 'mock' } } }, tempDir()));
  await pull(from.base, 'a-long-enough-token', services, createScrubber(['memo']));
  const store = services[0]!.store;
  store.flush();
  assert.doesNotMatch(JSON.stringify([...store.recordings(), ...store.listEndpoints()]), /private/);
  assert.deepEqual(store.learned('GET', '/orders/2')?.schema?.properties.memo.examples, ['[redacted]']);
});

test('mocked writes respect redaction and nested response fields, including empty updates', async () => {
  const file = join(tempDir(), 'spec.json');
  const schema = { type: 'object', properties: {
    id: { type: 'integer' }, name: { type: 'string' }, pin: { type: 'string', writeOnly: true },
    details: { type: 'array', items: { type: 'object', properties: { note: { type: 'string' } } } },
  } };
  const ok = { responses: { 200: { content: { 'application/json': { schema } } } } };
  writeFileSync(file, JSON.stringify({ paths: { '/items': { post: ok }, '/items/{id}': {
    get: ok, patch: ok, put: { responses: { 204: {} } },
  } } }));
  const { call } = await setup({ mode: 'mock', openapi: file }, { redact: ['note'] });
  const input = { name: 'kept', password: 'private', pin: 'private', details: [{ note: 'private', other: 'private' }] };
  for (const method of ['POST', 'PATCH', 'PUT']) {
    const result = await call('/shop/items' + (method === 'POST' ? '' : '/1'), send(method, input));
    assert.doesNotMatch(JSON.stringify(result.body), /private/);
    const { body } = await call('/shop/items/' + (method === 'POST' ? result.body.id : 1));
    assert.equal(body.name, 'kept');
    assert.deepEqual(body.details, [{ note: '[redacted]' }]);
    assert.doesNotMatch(JSON.stringify(body), /private/);
  }
});
