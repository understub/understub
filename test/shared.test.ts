import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { parseConfig } from '../src/config.ts';
import { purge } from '../src/purge.ts';
import { emptyShape, mergeShapes, observe } from '../src/shape.ts';
import { openStores } from '../src/shared.ts';
import type { Json } from '../src/util.ts';
import { cleanup, post, setup } from './setup.ts';

const learn = (...all: Json[]) => {
  const s = emptyShape();
  for (const x of all) observe(s, x);
  return s;
};

test('merged shapes equal what one instance would have learned', () => {
  const a: Json[] = [{ id: 1, at: '2026-01-01', n: null, tags: ['x'] }, { id: 2.5, by: { '1001': true, '1002': false } }, [], 'text'];
  const b: Json[] = [{ id: 9, at: 'soon', extra: { deep: 1 }, tags: [] }, { by: { '1003': true } }, null, 7, true];
  assert.deepEqual(mergeShapes(learn(...a), learn(...b)), learn(...a, ...b));
  assert.deepEqual(mergeShapes(learn(), learn(...b)), learn(...b));
});

test('a wrong database address is refused without showing it', () => {
  const services = { shop: { mode: 'mock' } };
  assert.throws(() => parseConfig({ database: 'mysql://me:hunter2@db/x', services }, '/'), (e: Error) => /^database: /.test(e.message) && !e.message.includes('hunter2'));
});

const { UNDERSTUB_TEST_DATABASE: server } = process.env;
const options = { skip: server ? false : 'set UNDERSTUB_TEST_DATABASE to run this' };

/** A schema of its own, so that tests can run side by side. */
async function database() {
  const schema = `t${randomBytes(6).toString('hex')}`;
  const pool = new pg.Pool({ connectionString: server, max: 1 });
  await pool.query(`create schema ${schema}`);
  cleanup.unshift(async () => {
    await pool.query(`drop schema ${schema} cascade`);
    await pool.end();
  });
  const url = new URL(server!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return { url: url.href, query: (sql: string) => pool.query(sql.replaceAll('understub_', `${schema}.understub_`)) };
}

const statusOf = (x: { app: { status(): object } }) => x.app.status() as any;
const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (ok()) return;
    await sleep(50);
  }
  assert.fail(`waited too long for: ${what}`);
};

test('instances share recordings, outages, writes and modes', options, async () => {
  const db = await database();
  const a = await setup({ failures: 1, retryEvery: '20s' }, { database: db.url, optionalHints: true });
  const b = await a.start();
  await Promise.all([1, 2, 3].map((id) => a.call(`/shop/orders/${id}`)));
  await b.call('/shop/orders/4');
  await b.call('/shop/orders');
  await a.call('/shop/orders', post({ name: 'x' }));
  await until('both know all recordings', () => [a, b].every((x) => statusOf(x).services[0].recordings === 6));

  a.state.failure = 503;
  assert.equal((await a.call('/shop/orders/4')).source, 'recording', 'learned by the other one');
  await until('the other instance hears about it', () => statusOf(b).services[0].serving === 'mock');
  assert.equal((await b.call('/shop/orders/77')).body.id, 77);
  await until('one outage with both endpoints', () => [a, b].every((x) => statusOf(x).outages.length === 1 && statusOf(x).outages[0].endpoints.length === 1));

  // Straight after each other, on different instances.
  for (let i = 0; i < 5; i++) {
    const [one, two] = i % 2 ? [a, b] : [b, a];
    const made = await one.call('/shop/orders', post({ name: `new ${i}` }));
    assert.equal((await two.call(`/shop/orders/${made.body.id}`)).body.name, `new ${i}`);
    assert.equal((await two.call('/shop/orders')).body.length, 3 + i);
  }

  // A restart keeps the writes and the outage.
  await b.app.close();
  const c = await a.start();
  assert.equal(statusOf(c).services[0].remembered, 5);
  a.state.failure = 'none';
  assert.equal((await c.call('/shop/orders/1')).source, 'live', 'a new instance checks for itself');
  await until('everyone is live again', () => statusOf(a).services[0].serving === 'live' && statusOf(a).services[0].remembered === 0);
  await until('the outage ended', () => Boolean(statusOf(a).outages[0].endedAt));
  assert.equal(statusOf(a).outages.length, 1);

  await a.call('/__understub/mode', post({ service: 'shop', mode: 'mock' }));
  await until('the mode arrives', () => statusOf(c).services[0].mode === 'mock');
  const d = await a.start();
  assert.equal(statusOf(d).services[0].mode, 'mock', 'and survives a restart');
});

test('nothing learned at the same time gets lost', options, async () => {
  const db = await database();
  const config = parseConfig({ database: db.url, maxRecordings: 500, services: { shop: { mode: 'mock' } } }, '/');
  const all = Array.from({ length: 4 }, () => openStores(config, () => {}));
  await Promise.all(all.map((s) => s.shared!.sync()));
  for (let round = 0; round < 10; round++) {
    await Promise.all(all.map(async ({ services, shared }, i) => {
      const { store } = services[0]!;
      for (let n = 0; n < 10; n++) {
        const id = 1000 * (i + 1) + round * 10 + n;
        store.save(String(id).padStart(24, '0'), { recordedAt: '', method: 'GET', path: `/o/${id}`, query: '', status: 200, headers: {}, body: { id, text: 'nul \u0000 ok' } });
        store.learn('GET', `/o/${id}`, 200, { id, text: 'nul \u0000 ok' });
      }
      await shared!.sync();
    }));
  }
  await Promise.all(all.map((s) => s.shared!.sync()));
  for (const { services, shared } of all) {
    assert.equal(shared!.status.problem, null);
    const { store } = services[0]!;
    assert.deepEqual(store.counts, { recordings: 400, endpoints: 1 });
    assert.equal(store.listEndpoints()[0]!.shape.n, 400);
    assert.equal(store.learned('GET', '/o/5')!.links.id, '5');
  }
  for (const { shared } of all) assert.equal(await shared!.close(), undefined);
});

test('old recordings are removed from the database', options, async () => {
  const db = await database();
  const stores = openStores(parseConfig({ database: db.url, maxRecordings: 5, services: { shop: { mode: 'mock' } } }, '/'), () => {});
  for (let i = 0; i < 12; i++) stores.services[0]!.store.save(String(i).padStart(24, '0'), { recordedAt: '', method: 'GET', path: '/', query: '', status: 200, headers: {}, body: i });
  await stores.shared!.close();
  const { rows } = await db.query("select data from understub_items where kind = 'recording' order by version");
  assert.deepEqual(rows.map((r) => JSON.parse(r.data).recording.body), [7, 8, 9, 10, 11]);
});

test('live traffic goes on without the database, and catches up afterwards', options, async () => {
  const db = await database();
  const to = new URL(server!);
  const sockets = new Set<net.Socket>();
  // Stands between Understub and the database, so that the connection can be cut.
  let cut = true;
  const link = net.createServer((s) => {
    if (cut) return void s.destroy();
    const up = net.connect(Number(to.port || 5432), to.hostname);
    for (const x of [s, up]) sockets.add(x.on('error', () => {}).on('close', () => (s.destroy(), up.destroy())));
    s.pipe(up).pipe(s);
  });
  await new Promise<void>((ok) => link.listen(0, '127.0.0.1', ok));
  cleanup.push(() => void link.close());
  const url = new URL(db.url);
  url.host = `127.0.0.1:${(link.address() as net.AddressInfo).port}`;

  const a = await setup({ failures: 1 }, { database: url.href });
  assert.equal((await a.call('/shop/orders/1')).source, 'live', 'starts without a database');
  assert.equal(statusOf(a).database.connected, false);
  cut = false;
  await until('it connects', () => statusOf(a).database.connected);
  const b = await a.start();
  assert.equal(statusOf(b).services[0].recordings, 1);

  cut = true;
  for (const s of sockets) s.destroy();
  await a.call('/shop/orders/2');
  await until('it notices', () => !statusOf(a).database.connected);
  const began = Date.now();
  a.state.failure = 503;
  assert.equal((await a.call('/shop/orders/2')).source, 'recording');
  assert.ok(Date.now() - began < 400, 'does not wait for the database');
  assert.equal((await a.call('/__understub/health')).status, 200);
  a.state.failure = 'none';
  cut = false;
  await until('what happened meanwhile arrives', () => statusOf(b).services[0].recordings === 2);
});

test('an outage that all instances notice at once is one outage', options, async () => {
  const db = await database();
  const a = await setup({ failures: 1 }, { database: db.url });
  const all = [a, await a.start(), await a.start()];
  a.state.failure = 503;
  await Promise.all(all.map((x, i) => x.call(`/shop/orders${'/1'.repeat(i)}`)));
  await sleep(1500);
  await until('all agree', () => all.every((x) => statusOf(x).outages.length === 1 && statusOf(x).outages[0].endpoints.length === 3));
});

test('remembered updates are scrubbed before storage, replication and restart', options, async () => {
  const db = await database();
  const a = await setup({}, { database: db.url, redact: ['memo'] });
  const patch = (body: object) => a.call('/shop/orders/7', { ...post(body), method: 'PATCH' });
  await patch({ name: 'first' });
  await a.call('/__understub/mode', post({ service: 'shop', mode: 'mock' }));
  const b = await a.start();
  await patch({ name: 'kept', password: 'private', info: { memo: 'private' } });
  const { rows } = await db.query("select data from understub_items where kind = 'memory'");
  assert.equal(rows.length, 1);
  assert.doesNotMatch(rows[0].data, /private/);
  for (const instance of [a, b, await a.start()]) {
    const { body } = await instance.call('/shop/orders/7');
    assert.equal(body.name, 'kept');
    assert.doesNotMatch(JSON.stringify(body), /private/);
  }
});

test('offline Postgres purge previews and removes only selected data', options, async () => {
  const db = await database();
  const config = parseConfig({ database: db.url, services: { shop: { mode: 'mock' }, other: { mode: 'mock' } } }, '/');
  const stores = openStores(config);
  for (const service of stores.services) {
    service.store.learn('GET', '/items', 200, { id: 1 });
    stores.shared!.mode(service);
  }
  await stores.shared!.close();
  assert.equal((await purge(config, 'shop')).endpoint, 1);
  assert.equal((await purge(config, 'shop', true)).endpoint, 1);
  assert.equal((await purge(config, 'shop')).endpoint, 0);
  assert.equal((await purge(config, 'other')).endpoint, 1);
  assert.equal((await db.query("select * from understub_items where kind = 'mode'")).rows.length, 2);
});
