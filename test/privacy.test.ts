import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseConfig } from '../src/config.ts';
import { purge } from '../src/purge.ts';
import { createServices } from '../src/recorder.ts';
import { createScrubber } from '../src/scrub.ts';
import { exportAll, importHar } from '../src/share.ts';
import { post, setup } from './setup.ts';

test('strict replay requires all identity values, never sharing learned examples', async () => {
  const { call, state, app } = await setup({
    strictVary: true, vary: ['x-tenant', { header: 'authorization', claims: ['sub', 'org.id'] }],
  });
  const as = (sub: string, org?: string) => ({
    headers: { 'x-tenant': 'a', authorization: 'Bearer x.' + Buffer.from(JSON.stringify({ sub, org: { id: org } })).toString('base64url') + '.x' },
  });
  assert.equal((await call('/shop/orders/1')).status, 400);
  assert.equal((await call('/shop/orders/1', as('ann'))).headers.get('x-understub-match'), 'missing-identity');
  assert.equal(state.hits, 0);
  await call('/shop/orders/1', as('ann', 'north'));
  assert.equal((app.status() as any).services[0].endpoints, 0);
  state.failure = 'reset';
  assert.equal((await call('/shop/orders/1', as('ann', 'north'))).headers.get('x-understub-match'), 'exact');
  assert.equal((await call('/shop/orders/1', as('ann', 'south'))).source, 'none');
  assert.equal((await call('/shop/orders/1', as('bob', 'north'))).source, 'none');
});

test('excluded prefixes never record or fall back, including HAR and export', async () => {
  const { call, state, app, dataDir, target } = await setup({ passthrough: ['/orders/1', '/session'] });
  const first = await call('/shop/orders/1', { headers: { 'if-none-match': '*' } });
  assert.equal(first.headers.get('x-understub-match'), 'passthrough');
  assert.equal(state.last?.headers['if-none-match'], '*');
  await call('/shop/session');
  await call('/shop/orders/1/detail', post({ name: 'one' }));
  assert.equal((app.status() as any).services[0].recordings, 0);
  await call('/shop/orders/11');
  assert.equal((app.status() as any).services[0].recordings, 1);
  state.failure = 503;
  assert.equal((await call('/shop/orders/1')).status, 503);
  assert.equal((app.status() as any).outages.length, 0);
  await call('/__understub/mode', post({ service: 'shop', mode: 'mock' }));
  const hits = state.hits;
  assert.equal((await call('/shop/%73ession')).status, 503);
  assert.equal(state.hits, hits);
  await app.close();
  const config = parseConfig({ dataDir, services: { shop: { target: target + '/api', passthrough: ['/orders'] } } }, dataDir);
  const services = createServices(config);
  const har = { log: { entries: [{ request: { url: target + '/api/orders/7', method: 'GET' }, response: { status: 204 } }] } };
  assert.equal(importHar(JSON.stringify(har), config, services, createScrubber()).recordings, 0);
  assert.deepEqual([...exportAll(services)], []);
});

test('expired recordings are skipped and fresh identical responses restore replay', async () => {
  const { call, state } = await setup({ maxAge: '250ms' });
  await call('/shop/orders/1');
  await sleep(300);
  state.failure = 503;
  assert.equal((await call('/shop/orders/1')).headers.get('x-understub-match'), 'expired-learned');
  state.failure = 'none';
  await call('/shop/orders/1');
  state.failure = 503;
  assert.equal((await call('/shop/orders/1')).headers.get('x-understub-match'), 'exact');
});

test('reject never reports a successful mocked write', async () => {
  const { call, state } = await setup({ writes: 'reject' });
  await call('/shop/orders', post({ name: 'real' }));
  state.failure = 'reset';
  const failed = await call('/shop/orders', post({ name: 'real' }));
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('x-understub-match'), 'write-rejected');
  assert.equal((await call('/__understub/status')).body.services[0].remembered, 0);
});

test('detailed status needs control access and export always needs a token', async () => {
  const local = await setup();
  assert.equal((await local.call('/__understub/export')).status, 403);
  const token = 'a-long-enough-token';
  const { call, state } = await setup({}, { token });
  state.failure = 503;
  await call('/shop/orders/1');
  const publicView = (await call('/__understub/status')).body;
  assert.deepEqual(Object.keys(publicView.services[0]).sort(), ['mode', 'name', 'serving']);
  assert.deepEqual(publicView.outages, []);
  const full = (await call('/__understub/status', { headers: { authorization: 'Bearer ' + token } })).body;
  assert.equal(full.outages.length, 1);
  const page = await call('/__understub');
  new Function(page.body.split('<script>')[1].split('</script>')[0]);
});

test('file purge previews exactly one service and leaves unrelated files intact', async () => {
  const { call, app, dataDir } = await setup();
  await call('/shop/orders/1');
  await app.close();
  const config = parseConfig({ dataDir, services: { shop: { mode: 'mock' } } }, dataDir);
  const file = join(dataDir, 'shop', 'recordings', 'notes.txt');
  writeFileSync(file, 'keep');
  const journal = join(dataDir, 'outages.json');
  writeFileSync(journal, JSON.stringify([{ service: 'shop' }, { service: 'other' }]));
  await assert.rejects(purge(config, 'unknown', true), /configured service/);
  const counts = await purge(config, 'shop');
  assert.deepEqual(counts, { recording: 1, endpoint: 1, memory: 0, outage: 1, change: 0 });
  assert.deepEqual(await purge(config, 'shop', true), counts);
  assert.equal((await purge(config, 'shop')).recording, 0);
  assert.deepEqual(JSON.parse(readFileSync(journal, 'utf8')), [{ service: 'other' }]);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
});

test('privacy controls catch configuration mistakes', () => {
  const check = (s: object) => parseConfig({ services: { shop: { target: 'https://example.test', ...s } } }, '/');
  assert.throws(() => check({ strictVary: true }), /identity/);
  assert.throws(() => check({ strictVary: 'false' }), /strictVary/);
  assert.throws(() => check({ passthrough: ['auth*'] }), /passthrough/);
  assert.throws(() => check({ maxAge: '0d' }), /maxAge/);
  assert.equal(check({ maxAge: '7d' }).services[0]!.maxAgeMs, 604800000);
});

test('exact browser origins can exclude other local apps', async () => {
  const { call } = await setup({}, { allowLocalOrigins: false, cors: ['http://localhost:3000'] });
  for (const port of [3000, 3001]) {
    const origin = 'http://localhost:' + port;
    const r = await call('/shop/orders', { headers: { origin } });
    assert.equal(r.headers.get('access-control-allow-origin'), port === 3000 ? origin : null);
    const mode = await call('/__understub/mode', { ...post({ service: 'shop', mode: 'auto' }), headers: { origin } });
    assert.equal(mode.status, port === 3000 ? 200 : 403);
  }
});
