import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import https from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { Breaker } from './breaker.ts';
import type { Config, ServiceConfig } from './config.ts';
import { echo, generate } from './generate.ts';
import { OpenApi } from './openapi.ts';
import { createScrubber, type Scrubber } from './scrub.ts';
import { Store } from './store.ts';
import { canonical, seedOf, sha256, type Json } from './util.ts';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const RECORDED_HEADERS = /^(content-type|content-language|link|location|x-(total|page|per-page|pagination).*)$/;
const GATEWAY_ERRORS = new Set([502, 503, 504]);
const LIMIT_PARAMS = ['limit', 'per_page', 'perPage', 'page_size', 'pageSize', 'size', 'take', 'first'];
const EXPOSED = 'x-understub-source, x-understub-reason, x-understub-recorded-at';

interface Service {
  config: ServiceConfig;
  breaker: Breaker;
  store: Store;
  openapi?: OpenApi;
}

interface Exchange {
  method: string;
  /** Path below the service prefix, always starting with "/". */
  path: string;
  /** Raw query including "?", or empty. */
  search: string;
  query: string;
  body: Buffer;
  json?: Json;
  key: string;
}

interface Reply {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Buffer;
}

type Outcome =
  | { kind: 'sent'; status: number }
  | { kind: 'aborted' }
  | { kind: 'failed'; reason: string; reply?: Reply };

export interface Understub {
  server: http.Server;
  status(): object;
  close(): Promise<void>;
}

const parseJson = (b: Buffer): Json | undefined => {
  try {
    return JSON.parse(b.toString('utf8'));
  } catch {
    return undefined;
  }
};

const isJson = (type: string | undefined) => /[/+]json\b/i.test(type ?? '');

const decompress = (b: Buffer, encoding: string | undefined, max: number): Buffer | undefined => {
  const opts = { maxOutputLength: max * 4 };
  try {
    switch ((encoding ?? 'identity').toLowerCase()) {
      case 'identity': return b;
      case 'gzip': return gunzipSync(b, opts);
      case 'br': return brotliDecompressSync(b, opts);
      case 'deflate': return inflateSync(b, opts);
    }
  } catch { /* leave unrecorded */ }
  return undefined;
};

const withoutHopByHop = (h: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const drop = new Set([...HOP_BY_HOP, ...String(h.connection ?? '').toLowerCase().split(',').map((s) => s.trim())]);
  return Object.fromEntries(Object.entries(h).filter(([k]) => !drop.has(k)));
};

export function createUnderstub(config: Config, log: (line: string) => void = console.log): Understub {
  const scrub: Scrubber = createScrubber(config.redact);
  const services: Service[] = config.services
    .map((c) => ({
      config: c,
      breaker: new Breaker(c.failuresToOpen, c.retryEveryMs),
      store: new Store(config.dataDir, c.name, c.paths, config.maxRecordings),
      openapi: c.openapi ? new OpenApi(c.openapi) : undefined,
    }))
    .sort((a, b) => b.config.prefix.length - a.config.prefix.length);
  // Writes always use a fresh connection, so a stale keep-alive socket cannot fail one midway.
  const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) };

  const originAllowed = (origin: string) =>
    config.cors.includes('*') || config.cors.includes(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

  /** CORS for allowed browser origins, whether the answer is live or mocked. */
  const cors = (req: IncomingMessage, headers: OutgoingHttpHeaders): OutgoingHttpHeaders => {
    const origin = req.headers.origin;
    if (!origin || !originAllowed(origin)) return headers;
    const exposed = headers['access-control-expose-headers'];
    const names = Object.keys(headers).filter((h) => RECORDED_HEADERS.test(h));
    return {
      ...headers,
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-expose-headers': [exposed, EXPOSED, ...names].filter(Boolean).join(', '),
      vary: [headers.vary, 'Origin'].flat().filter(Boolean).join(', '),
    };
  };

  const send = (req: IncomingMessage, res: ServerResponse, r: Reply) => {
    const noBody = r.status === 204 || r.status === 304;
    const headers = { ...r.headers };
    if (noBody) delete headers['content-length'];
    else if (req.method !== 'HEAD') headers['content-length'] = r.body.length;
    res.writeHead(r.status, cors(req, headers));
    res.end(noBody || req.method === 'HEAD' ? undefined : r.body);
  };

  const sendJson = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) =>
    send(req, res, {
      status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
    });

  const readBody = async (req: IncomingMessage): Promise<Buffer | undefined> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req.iterator({ destroyOnReturn: false })) {
      if ((size += c.length) > config.maxBodyBytes) return undefined;
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  };

  const record = (svc: Service, ex: Exchange, status: number, headers: IncomingHttpHeaders, raw: Buffer) => {
    if (status < 200 || status > 299 || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(ex.method)) return;
    let body: Json | undefined;
    if (raw.length) {
      const text = decompress(raw, headers['content-encoding'], config.maxBodyBytes);
      const parsed = text && parseJson(text);
      if (parsed === undefined) return;
      body = scrub.json(parsed);
    }
    const kept: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (RECORDED_HEADERS.test(k) && v) kept[k] = scrub.text(rebase(svc.config, k, String(v)));
    }
    try {
      const path = scrub.text(ex.path);
      svc.store.save(ex.key, { recordedAt: new Date().toISOString(), method: ex.method, path, query: ex.query, status, headers: kept, body });
      svc.store.learn(ex.method, path, status, body);
    } catch (e) {
      log(`! ${svc.config.name}: could not record ${ex.method} ${ex.path}: ${(e as Error).message}`);
    }
  };

  const forward = (svc: Service, ex: Exchange, req: IncomingMessage, res: ServerResponse) =>
    new Promise<Outcome>((resolve) => {
      const target = svc.config.target!;
      const secure = target.protocol === 'https:';
      const safe = ex.method === 'GET' || ex.method === 'HEAD';
      const headers = withoutHopByHop(req.headers);
      headers.host = target.host;
      headers['accept-encoding'] = /\bgzip\b/.test(String(req.headers['accept-encoding'])) ? 'gzip' : 'identity';
      delete headers.expect;
      delete headers['content-length'];
      if (ex.body.length || !safe) headers['content-length'] = ex.body.length;
      if (!svc.store.has(ex.key)) {
        // Ask for the full response once, since a 304 would leave nothing to replay.
        delete headers['if-none-match'];
        delete headers['if-modified-since'];
      }

      let done = false;
      let current: http.ClientRequest;
      const finish = (o: Outcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        res.off('close', onClose);
        resolve(o);
      };
      const fail = (reason: string) => {
        finish({ kind: 'failed', reason });
        current.destroy();
      };
      const onClose = () => {
        finish({ kind: 'aborted' });
        current.destroy();
      };
      const timer = setTimeout(() => fail(`timeout after ${svc.config.timeoutMs}ms`), svc.config.timeoutMs);
      res.once('close', onClose);

      const attempt = (retry: boolean) => {
        const up = (current = (secure ? https : http).request({
          protocol: target.protocol,
          hostname: target.hostname.replace(/^\[|\]$/g, ''),
          port: target.port || undefined,
          method: ex.method,
          path: target.pathname.replace(/\/+$/, '') + ex.path + ex.search,
          headers,
          agent: safe ? agents[target.protocol as 'http:' | 'https:'] : false,
        }));
        up.on('error', (e: NodeJS.ErrnoException) => {
          if (done) return;
          if (retry && up.reusedSocket && e.code === 'ECONNRESET') return attempt(false);
          fail(e.code ?? e.message);
        });
        up.on('response', (r) => onResponse(r));
        up.end(ex.body);
      };

      const onResponse = (r: IncomingMessage) => {
        const status = r.statusCode ?? 502;
        const out = withoutHopByHop(r.headers);
        if (typeof out.location === 'string') out.location = rebase(svc.config, 'location', out.location);
        if (Array.isArray(out['set-cookie'])) out['set-cookie'] = out['set-cookie'].map((c) => c.replace(/;\s*domain=[^;]*/i, ''));
        out['x-understub-source'] = 'live';

        const chunks: Buffer[] = [];
        let size = 0;
        let streaming = false;
        const stream = () => {
          // Large, non-JSON or endless responses pass straight through and are not recorded.
          streaming = true;
          clearTimeout(timer);
          res.writeHead(status, cors(req, out));
          for (const c of chunks) res.write(c);
          r.pipe(res);
          r.on('error', () => res.destroy());
          res.off('close', onClose);
          res.once('close', () => (r.complete ? undefined : current.destroy()));
          finish({ kind: 'sent', status });
        };
        const empty = status === 204 || status === 205 || r.headers['content-length'] === '0';
        if (ex.method !== 'HEAD' && !empty && !GATEWAY_ERRORS.has(status) && !isJson(r.headers['content-type'])) return stream();

        r.on('data', (c: Buffer) => {
          if (streaming) return;
          chunks.push(c);
          if ((size += c.length) > config.maxBodyBytes) stream();
        });
        r.on('error', (e: NodeJS.ErrnoException) => streaming || done || fail(e.code ?? e.message));
        r.on('end', () => {
          if (streaming || done) return;
          const reply: Reply = { status, headers: out, body: Buffer.concat(chunks) };
          if (GATEWAY_ERRORS.has(status)) return finish({ kind: 'failed', reason: `HTTP ${status}`, reply });
          finish({ kind: 'sent', status });
          send(req, res, reply);
          record(svc, ex, status, r.headers, reply.body);
        });
      };
      attempt(safe);
    });

  /** A recording if there is one, otherwise data generated from the spec or the learned shape. */
  const mock = (svc: Service, ex: Exchange): (Reply & { source: string }) | undefined => {
    const method = ex.method === 'HEAD' ? 'GET' : ex.method;
    const rec = svc.store.find(ex.key);
    if (rec) {
      return {
        source: 'recording',
        status: rec.status,
        headers: { ...rec.headers, 'x-understub-recorded-at': rec.recordedAt },
        body: rec.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(rec.body)),
      };
    }

    const seed = seedOf(svc.config.name, ex.key);
    const params = new URLSearchParams(ex.search);
    const asked = LIMIT_PARAMS.map((p) => params.get(p)).find((v) => v && /^\d+$/.test(v));
    const limit = asked ? Number(asked) : undefined;
    const reply = (status: number, body: Json | undefined) => ({
      source: 'synthetic',
      status,
      headers: { 'content-type': 'application/json' } as OutgoingHttpHeaders,
      body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)),
    });

    const op = svc.openapi?.match(method, ex.path);
    if (op) {
      if (!op.schema) return reply(op.status, op.example);
      const links: Record<string, string> = {};
      const last = /\{([^}]+)\}\/?$/.exec(op.template)?.[1];
      for (const [name, value] of Object.entries(op.params)) {
        const fields = name === last ? ['id', name, 'data.id', `data.${name}`] : [];
        if (name.toLowerCase() !== 'id') fields.push(name, `*.${name}`, `data.*.${name}`, `items.*.${name}`);
        for (const f of fields) links[f] = value;
      }
      const body = generate(op.schema, { seed, doc: op.doc, links, limit });
      return reply(op.status, method === 'GET' || ex.json === undefined ? body : echo(op.schema, body, ex.json, op.doc));
    }

    const known = svc.store.learned(method, scrub.text(ex.path));
    if (known) {
      if (!known.schema) return reply(known.status, undefined);
      const body = generate(known.schema, { seed, links: known.links, limit });
      return reply(known.status, method === 'GET' || ex.json === undefined ? body : echo(known.schema, body, ex.json));
    }
    return undefined;
  };

  const status = () => ({
    services: services.map(({ config: c, breaker, store, openapi }) => ({
      name: c.name,
      prefix: c.prefix || '/',
      mode: c.mode,
      serving: c.mode === 'mock' || (c.mode === 'auto' && breaker.open) ? 'mock' : 'live',
      lastError: breaker.lastError ?? null,
      ...store.counts,
      openapiOperations: openapi?.operations ?? 0,
    })),
  });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '/';
    if (!url.startsWith('/')) return sendJson(req, res, 400, { error: 'understub: expected a path, not an absolute URL' });
    const q = url.indexOf('?');
    const fullPath = q < 0 ? url : url.slice(0, q);
    const search = q < 0 ? '' : url.slice(q);

    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] && originAllowed(req.headers.origin ?? '')) {
      return send(req, res, {
        status: 204,
        headers: {
          'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE',
          'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '',
        },
        body: Buffer.alloc(0),
      });
    }
    if (fullPath === '/__understub/status') return sendJson(req, res, 200, status());

    const svc = services.find((s) => fullPath === s.config.prefix || fullPath.startsWith(`${s.config.prefix}/`));
    if (!svc) {
      return sendJson(req, res, 404, { error: 'understub: no service matches this path', prefixes: services.map((s) => s.config.prefix || '/') });
    }
    const body = await readBody(req);
    if (!body) return sendJson(req, res, 413, { error: `understub: request body is over maxBodyBytes (${config.maxBodyBytes})` }, { connection: 'close' });

    const method = req.method ?? 'GET';
    const path = fullPath.slice(svc.config.prefix.length) || '/';
    const query = scrub.query(search);
    const json = body.length && isJson(req.headers['content-type']) ? parseJson(body) : undefined;
    // Secrets are removed before hashing, so rotating tokens still match a recording.
    const bodyKey = json === undefined ? body : canonical(scrub.json(json));
    const vary = svc.config.vary.map((h) => `${h}=${req.headers[h] ?? ''}`).join('\n');
    const key = sha256(method === 'HEAD' ? 'GET' : method, path, query, bodyKey, vary).slice(0, 24);
    const ex: Exchange = { method, path, search, query, body, json, key };

    const { mode, name } = svc.config;
    const line = `${method} ${svc.config.prefix}${scrub.text(path)}`;
    let failed: Extract<Outcome, { kind: 'failed' }> = {
      kind: 'failed',
      reason: mode === 'mock' ? 'mock mode' : `service down (${svc.breaker.lastError})`,
    };
    if (mode === 'live' || (mode === 'auto' && svc.breaker.allow())) {
      const outcome = await forward(svc, ex, req, res);
      if (outcome.kind === 'aborted') return svc.breaker.release();
      if (outcome.kind === 'sent') {
        if (svc.breaker.success()) log(`* ${name} is back; using live responses`);
        return log(`${line} -> ${outcome.status} live`);
      }
      failed = outcome;
      if (svc.breaker.failure(outcome.reason) && mode === 'auto') log(`* ${name} is down (${outcome.reason}); using mocked responses`);
    }

    const m = mode === 'live' ? undefined : mock(svc, ex);
    if (m) {
      log(`${line} -> ${m.status} ${m.source} (${failed.reason})`);
      const headers = { 'cache-control': 'no-store', ...m.headers, 'x-understub-source': m.source, 'x-understub-reason': failed.reason };
      return send(req, res, { ...m, headers });
    }
    log(`${line} -> ${failed.reply?.status ?? 502} no mock available (${failed.reason})`);
    if (failed.reply) return send(req, res, failed.reply);
    sendJson(req, res, 502, {
      error: `understub: no ${mode === 'live' ? 'live response' : 'recording, spec or learned shape'} for ${method} ${scrub.text(path)}`,
      service: name,
      reason: failed.reason,
    }, { 'x-understub-source': 'none', 'x-understub-reason': failed.reason });
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: Error) => {
      if (res.destroyed) return;
      log(`! ${req.method} ${scrub.text(req.url ?? '')}: ${e.stack}`);
      if (res.headersSent) res.destroy();
      else sendJson(req, res, 500, { error: `understub: internal error: ${e.message}` });
    });
  });

  return {
    server,
    status,
    close: () =>
      new Promise((resolve) => {
        for (const s of services) s.store.flush();
        for (const a of Object.values(agents)) a.destroy();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Point redirects and pagination links that lead to the target back through the proxy. */
function rebase(c: ServiceConfig, header: string, value: string): string {
  if (!c.target || (header !== 'location' && header !== 'link')) return value;
  const base = c.target.pathname.replace(/\/+$/, '');
  const absolute = c.target.origin + base;
  if (header === 'link') return value.replaceAll(`<${absolute}/`, `<${c.prefix}/`).replaceAll(`<${base}/`, `<${c.prefix}/`);
  if (value === absolute || value.startsWith(`${absolute}/`)) return c.prefix + value.slice(absolute.length);
  if (value.startsWith('/') && !value.startsWith('//') && value.startsWith(`${base}/`)) return c.prefix + value.slice(base.length);
  return value;
}
