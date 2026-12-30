import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parseConfig } from '../src/config.ts';
import { createUnderstub } from '../src/proxy.ts';

export const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

export type Failure = 'none' | 'hang' | 'reset' | 'truncate' | number;

const listen = (s: http.Server) =>
  new Promise<string>((ok) => s.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

export async function setup(service: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const state = { failure: 'none' as Failure, errorBody: { error: 'upstream' }, delay: 0, hits: 0, last: undefined as http.IncomingMessage | undefined, order: {} as Record<string, unknown> };
  const upstream = http.createServer(async (req, res) => {
    state.hits++;
    state.last = req;
    let sent = '';
    for await (const c of req) sent += c;
    const json = (status: number, body: unknown, headers = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    if (state.delay) await new Promise((ok) => setTimeout(ok, state.delay));
    if (state.failure === 'hang') return;
    if (state.failure === 'reset') return void req.socket.destroy();
    if (state.failure === 'truncate') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
      res.write('{"id":');
      return void setTimeout(() => req.socket.destroy(), 20);
    }
    if (typeof state.failure === 'number') return void json(state.failure, state.errorBody);

    const url = new URL(req.url!, 'http://x');
    const order = /^\/api\/orders\/(\d+)$/.exec(url.pathname)?.[1];
    if (req.method === 'POST') {
      const body = JSON.parse(sent);
      return void json(201, { id: 5000 + state.hits, name: body.name, createdAt: '2026-12-01T10:00:00Z' });
    }
    if (req.method === 'DELETE') return void res.writeHead(204).end();
    if (order) return void json(200, { id: Number(order), status: 'shipped', total: 19.95, ...state.order });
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
  const start = async (changed: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => {
    const app = createUnderstub(parseConfig({
      dataDir, ...extra, ...more,
      services: { shop: { target: `${target}/api`, timeout: '200ms', retryEvery: '100ms', ...service, ...changed } },
    }, dataDir), () => {});
    await app.ready();
    const base = await listen(app.server);
    cleanup.push(() => app.close());
    const call = async (path: string, init: RequestInit = {}) => {
      const r = await fetch(base + path, { redirect: 'manual', ...init });
      const text = await r.text();
      let body: any = text;
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      return { status: r.status, source: r.headers.get('x-understub-source'), headers: r.headers, body };
    };
    return { app, call, base };
  };
  return { state, dataDir, target, start, ...(await start()) };
}

export const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

