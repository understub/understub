import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import https from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { createAdmin, isLocalOrigin } from './admin.ts';
import type { Config, Mode } from './config.ts';
import { optionalInSchema } from './drift.ts';
import { echo, generate } from './generate.ts';
import {
  describeRequest, isJson, parseJson, passesThrough, rebase, record, tldFor, varyOf,
  RECORDED_HEADERS, RECORDED_METHODS, type Exchange, type Outage, type Service,
} from './recorder.ts';
import { openStores } from './shared.ts';
import { createScrubber, type Scrubber } from './scrub.ts';
import { hostName, seedOf, type Json } from './util.ts';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const GATEWAY_ERRORS = new Set([502, 503, 504]);
const LIMIT_PARAMS = ['limit', 'per_page', 'perPage', 'page_size', 'pageSize', 'size', 'take', 'first'];
const EXPOSED = 'x-understub-source, x-understub-reason, x-understub-recorded-at, x-understub-optional, x-understub-match, x-understub-remembered';
const MAX_OUTAGE_ENDPOINTS = 50;

interface Answer {
  source: 'recording' | 'synthetic';
  status: number;
  headers: OutgoingHttpHeaders;
  body: Json | undefined;
}

interface Reply {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Buffer;
}

type Outcome =
  | { kind: 'sent'; status: number }
  | { kind: 'aborted' }
  | { kind: 'failed'; reason: string; reply?: Reply; oversized?: { stream(): void; discard(): void } };

export interface Understub {
  server: http.Server;
  status(): object;
  /** Loads what other instances already know. Resolves right away without a database. */
  ready(): Promise<void>;
  /** Stops taking requests, and gives running ones `graceMs` to finish. */
  close(graceMs?: number): Promise<void>;
}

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

/**
 * Browsers refuse a cookie for a domain that the page is not part of, so that attribute goes. On an address
 * such as local.example.com it stays: without it, there would be a second cookie beside the shared one.
 */
const cookieFor = (host: string | undefined, cookie: string): string => {
  const domain = /;\s*domain=\.?([^;]*)/i.exec(cookie)?.[1]?.trim().toLowerCase();
  const name = hostName(host);
  return domain && (name === domain || name.endsWith(`.${domain}`)) ? cookie : cookie.replace(/;\s*domain=[^;]*/i, '');
};

export function createUnderstub(config: Config, log: (line: string) => void = console.log): Understub {
  const scrub: Scrubber = createScrubber(config.redact);
  const { services, outages, changes, shared } = openStores(config, log);
  let closing = false;
  /** Outages going on now, by service. */
  const current = new Map<string, Outage>();
  // Writes always use a fresh connection, so a stale keep-alive socket cannot fail one midway.
  const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) };

  const originAllowed = (origin: string) =>
    config.cors.includes('*') || config.cors.includes(origin) || (config.allowLocalOrigins && isLocalOrigin(origin));

  /** CORS for allowed browser origins, whether the answer is live or mocked. */
  const cors = (req: IncomingMessage, headers: OutgoingHttpHeaders): OutgoingHttpHeaders => {
    const origin = req.headers.origin;
    if (!origin) return headers;
    if (!originAllowed(origin)) {
      // An upstream may have a broader CORS policy than this proxy.
      return Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith('access-control-')));
    }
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

  const capture = (svc: Service, ex: Exchange, status: number, headers: IncomingHttpHeaders, raw: Buffer) => {
    if (status < 200 || status > 299 || !RECORDED_METHODS.includes(ex.method)) return;
    let body: Json | undefined;
    if (raw.length) {
      const text = decompress(raw, headers['content-encoding'], config.maxBodyBytes);
      body = text && parseJson(text);
      if (body === undefined) return;
    }
    const plain = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)]));
    try {
      const endpoint = `${ex.method} ${svc.store.templateOf(scrub.text(ex.path))}`;
      const now = new Date().toISOString();
      for (const d of record(svc, scrub, ex, { status, headers: plain, body })) {
        const known = changes.entries.find((c) => c.service === svc.config.name && c.endpoint === endpoint && c.path === d.path && c.kind === d.kind && c.source === d.source);
        if (known) {
          known.lastSeen = now;
          changes.changed(known);
        } else {
          log(`! ${svc.config.name} changed: ${endpoint}: ${d.message}`);
          changes.add({ service: svc.config.name, endpoint, ...d, firstSeen: now, lastSeen: now });
        }
      }
    } catch (e) {
      log(`! ${svc.config.name}: could not record ${ex.method} ${scrub.text(ex.path)}: ${(e as Error).message}`);
    }
  };

  /** Which requests an outage affected, for replaying it in tests later. */
  const noteOutage = (svc: Service, ex: Exchange, reason: string) => {
    const { name } = svc.config;
    let o = current.get(name);
    if (!o) {
      // A service that comes and goes within a minute is one outage, not many.
      const last = outages.entries.findLast((x) => x.service === name);
      // With a database, one that is still open was noticed by another instance.
      if (last && (last.endedAt ? Date.now() - Date.parse(last.endedAt) < 60_000 : shared)) {
        o = last;
        o.endedAt = null;
        current.set(name, o);
      }
    }
    if (!o) {
      o = { service: name, startedAt: new Date().toISOString(), endedAt: null, reason, endpoints: [] };
      current.set(name, o);
      outages.add(o);
    }
    const endpoint = `${ex.method} ${svc.store.templateOf(scrub.text(ex.path))}`;
    if (!o.endpoints.includes(endpoint) && o.endpoints.length < MAX_OUTAGE_ENDPOINTS) {
      o.endpoints.push(endpoint);
      outages.changed(o);
    }
  };

  const recovered = (svc: Service) => {
    const { name } = svc.config;
    const o = current.get(name) ?? (shared && outages.entries.findLast((x) => x.service === name && !x.endedAt));
    if (o) {
      o.endedAt ??= new Date().toISOString();
      current.delete(name);
      outages.changed(o);
    }
    if (svc.memory.size) log(`* ${name}: forgot ${svc.memory.size} mocked change(s), since live data is back`);
    svc.memory.clear();
  };

  const setMode = async (svc: Service, mode: Mode) => {
    svc.mode = mode;
    svc.breaker.reset();
    if (mode !== 'mock') recovered(svc);
    log(`* ${svc.config.name} set to ${mode}`);
    shared?.state(svc, false);
    shared?.mode(svc);
    await shared?.catchUp();
  };

  if (shared) {
    shared.hooks = {
      down: (svc, reason, atStart) => {
        // It may have recovered while nothing was running, so at the start the first request finds out.
        if (!svc.breaker.open) log(`* ${svc.config.name} is down (${reason}), as another instance noticed`);
        svc.breaker.trip(reason, atStart ? 0 : undefined);
      },
      up: (svc) => {
        if (svc.breaker.open) log(`* ${svc.config.name} is back, as another instance noticed`);
        svc.breaker.reset();
        current.delete(svc.config.name);
      },
      mode: (svc, mode) => {
        svc.mode = mode;
        svc.breaker.reset();
        log(`* ${svc.config.name} set to ${mode} on another instance`);
      },
    };
  }

  const forward = (svc: Service, target: URL, ex: Exchange, req: IncomingMessage, res: ServerResponse, bypass = false) =>
    new Promise<Outcome>((resolve) => {
      const secure = target.protocol === 'https:';
      const safe = ex.method === 'GET' || ex.method === 'HEAD';
      const headers = withoutHopByHop(req.headers);
      headers.host = target.host;
      headers['accept-encoding'] = /\bgzip\b/.test(String(req.headers['accept-encoding'])) ? 'gzip' : 'identity';
      delete headers.expect;
      delete headers['content-length'];
      if (ex.body.length || !safe) headers['content-length'] = ex.body.length;
      if (!bypass && safe && !svc.store.has(ex.key)) {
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
        if (Array.isArray(out['set-cookie'])) out['set-cookie'] = out['set-cookie'].map((c) => cookieFor(req.headers.host, c));
        out['x-understub-source'] = 'live';
        out['x-understub-match'] = bypass ? 'passthrough' : 'live';
        if (!bypass && config.optionalHints) Object.assign(out, hints(svc, ex));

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
        if (bypass) return stream();
        const empty = status === 204 || status === 205 || r.headers['content-length'] === '0';
        if (ex.method !== 'HEAD' && !empty && !GATEWAY_ERRORS.has(status) && !isJson(r.headers['content-type'])) return stream();

        r.on('data', (c: Buffer) => {
          if (streaming || done) return;
          chunks.push(c);
          if ((size += c.length) <= config.maxBodyBytes) return;
          if (!GATEWAY_ERRORS.has(status)) return stream();
          // Decide whether to replay before committing the error response to the client.
          r.pause();
          const discard = () => r.destroy();
          res.once('close', discard);
          finish({ kind: 'failed', reason: `HTTP ${status}`, oversized: {
            discard,
            stream: () => { res.off('close', discard); stream(); r.resume(); },
          } });
        });
        r.on('error', (e: NodeJS.ErrnoException) => streaming || done || fail(e.code ?? e.message));
        r.on('end', () => {
          if (streaming || done) return;
          const reply: Reply = { status, headers: out, body: Buffer.concat(chunks) };
          if (GATEWAY_ERRORS.has(status)) return finish({ kind: 'failed', reason: `HTTP ${status}`, reply });
          finish({ kind: 'sent', status });
          send(req, res, reply);
          capture(svc, ex, status, r.headers, reply.body);
        });
      };
      attempt(safe);
    });

  const hints = (svc: Service, ex: Exchange): OutgoingHttpHeaders => {
    if (!config.optionalHints || svc.config.strictVary) return {};
    let value = '';
    const method = ex.method === 'HEAD' ? 'GET' : ex.method;
    const op = svc.openapi?.match(method, ex.path);
    for (const f of op?.schema ? optionalInSchema(op.schema, op.doc) : svc.store.optional(method, scrub.text(ex.path))) {
      if (value.length + f.length > 1500) break;
      value += (value && ',') + f;
    }
    return value ? { 'x-understub-optional': value } : {};
  };

  /** A recording if there is one, otherwise data generated from the spec or the learned shape. */
  const invent = (svc: Service, ex: Exchange): Answer | undefined => {
    const method = ex.method === 'HEAD' ? 'GET' : ex.method;
    const rec = svc.store.find(ex.key);
    if (rec && !svc.store.expired(rec)) {
      return {
        source: 'recording',
        status: rec.status,
        headers: { ...rec.headers, 'x-understub-recorded-at': rec.recordedAt, 'x-understub-match': 'exact' },
        body: rec.body,
      };
    }

    const seed = seedOf(svc.config.name, ex.key);
    const params = new URLSearchParams(ex.search);
    const asked = LIMIT_PARAMS.map((p) => params.get(p)).find((v) => v && /^\d+$/.test(v));
    const limit = asked ? Number(asked) : undefined;
    const reply = (status: number, body: Json | undefined): Answer => ({
      source: 'synthetic',
      status,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        'x-understub-match': (rec ? 'expired-' : '') + (op ? 'openapi' : 'learned'),
      },
      body,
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

    if (svc.config.strictVary) return undefined;
    const known = svc.store.learned(method, scrub.text(ex.path));
    if (known) {
      if (!known.schema) return reply(known.status, undefined);
      const body = generate(known.schema, { seed, links: known.links, limit });
      return reply(known.status, method === 'GET' || ex.json === undefined ? body : echo(known.schema, body, ex.json));
    }
    return undefined;
  };

  /** What to answer while the service is down, including changes made since. */
  const mock = (svc: Service, ex: Exchange): (Reply & { source: string }) | undefined => {
    const reads = ex.method === 'GET' || ex.method === 'HEAD';
    // Only sanitized input may reach echo or the shared remembered-write store.
    if (!reads && ex.json !== undefined) ex = { ...ex, json: scrub.json(ex.json) };
    let answer = invent(svc, ex);
    const extra: OutgoingHttpHeaders = {};
    if (svc.config.writes === 'remember') {
      const { memory } = svc;
      if (reads) {
        const seen = memory.read(ex.scope, ex.path, ex.search, answer?.body);
        if (seen.changed) {
          extra['x-understub-remembered'] = 'true';
          extra['x-understub-match'] = 'remembered';
          const json = { 'content-type': 'application/json' };
          answer = seen.body === null
            ? { source: 'synthetic', status: 404, headers: json, body: { error: 'Not found' } }
            : { source: answer?.source ?? 'synthetic', status: answer?.status ?? 200, headers: { ...json, ...answer?.headers }, body: seen.body };
        }
      } else if (answer) {
        const item = () => {
          const get = describeRequest(scrub, { method: 'GET', path: ex.path, search: '', body: Buffer.alloc(0), type: undefined, vary: ex.vary });
          return invent(svc, get)?.body;
        };
        const op = svc.openapi?.match(ex.method, ex.path);
        const schema = op && (op.schema ?? svc.openapi?.match('GET', ex.path)?.schema);
        const sent = op && ex.json !== undefined
          ? (schema ? echo(schema, {}, ex.json, op.doc) : undefined)
          : ex.json;
        const body = answer.body === undefined ? undefined : scrub.json(answer.body);
        answer = { ...answer, body: memory.write(ex.scope, ex.method, ex.path, sent, body, item) };
      }
    }
    return answer && {
      ...answer,
      headers: { ...answer.headers, ...extra, ...hints(svc, ex) },
      body: answer.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(answer.body)),
    };
  };

  const status = () => ({
    services: services.map((svc) => ({
      name: svc.config.name,
      prefix: svc.config.prefix || '/',
      target: svc.config.target ? svc.config.target.origin : null,
      tlds: [...svc.config.targets.keys()],
      mode: svc.mode,
      configuredMode: svc.config.mode,
      serving: svc.mode === 'mock' || (svc.mode === 'auto' && svc.breaker.open) ? 'mock' : 'live',
      lastError: svc.breaker.lastError ?? null,
      ...svc.store.counts,
      openapiOperations: svc.openapi?.operations ?? 0,
      remembered: svc.memory.size,
    })),
    outages: outages.entries.slice(-20).reverse(),
    changes: changes.entries.slice(-50).reverse(),
    database: shared ? shared.status : null,
  });

  const forget = async (svc: Service) => {
    svc.memory.clear();
    await shared?.catchUp();
  };

  const admin = createAdmin({ config, services, status, setMode, forget, isClosing: () => closing, log });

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
    if (/^\/__understub(\/|$)/.test(fullPath)) return admin(req, res, fullPath, sendJson);

    const svc = services.find((s) => fullPath === s.config.prefix || fullPath.startsWith(`${s.config.prefix}/`));
    if (!svc) {
      return sendJson(req, res, 404, { error: 'understub: no service matches this path', prefixes: services.map((s) => s.config.prefix || '/') });
    }
    const body = await readBody(req);
    if (!body) return sendJson(req, res, 413, { error: `understub: request body is over maxBodyBytes (${config.maxBodyBytes})` }, { connection: 'close' });

    const method = req.method ?? 'GET';
    const path = fullPath.slice(svc.config.prefix.length) || '/';
    const header = (h: string) => Object.hasOwn(req.headers, h) ? String(req.headers[h]) : undefined;
    const tld = tldFor(svc.config, header);
    const bypass = passesThrough(svc.config, path);
    const vary = bypass ? '' : varyOf(svc.config, header, tld);
    if (vary === undefined) {
      return sendJson(req, res, 400, { error: 'understub: missing required identity' },
        { 'x-understub-source': 'none', 'x-understub-match': 'missing-identity' });
    }
    const ex = describeRequest(scrub, { method, path, search, body, type: header('content-type'), vary });
    if (bypass) {
      // A mock-only session must never send a real write, even on an excluded route.
      const headers = { 'x-understub-source': 'none', 'x-understub-match': 'passthrough' };
      if (svc.mode === 'mock') return sendJson(req, res, 503, { error: 'understub: path excluded from mocking' }, headers);
      const result = await forward(svc, svc.config.targets.get(tld ?? '') ?? svc.config.target!, ex, req, res, true);
      if (result.kind === 'failed') sendJson(req, res, 502, { error: 'understub: live service unavailable' }, headers);
      return;
    }
    const { name } = svc.config;
    const { mode } = svc;
    const line = `${method} ${svc.config.prefix}${scrub.text(path)}`;
    let failed: Extract<Outcome, { kind: 'failed' }> = {
      kind: 'failed',
      reason: mode === 'mock' ? 'mock mode' : `service down (${svc.breaker.lastError})`,
    };
    if (mode === 'live' || (mode === 'auto' && svc.breaker.allow())) {
      const outcome = await forward(svc, svc.config.targets.get(tld ?? '') ?? svc.config.target!, ex, req, res);
      if (outcome.kind === 'aborted') return svc.breaker.release();
      if (outcome.kind === 'sent') {
        if (svc.breaker.success()) {
          log(`* ${name} is back; using live responses`);
          shared?.state(svc, false);
        }
        recovered(svc);
        return log(`${line} -> ${outcome.status} live`);
      }
      failed = outcome;
      if (svc.breaker.failure(outcome.reason)) {
        if (mode === 'auto') log(`* ${name} is down (${outcome.reason}); using mocked responses`);
        shared?.state(svc, true, outcome.reason);
      }
    }

    if (mode !== 'mock') noteOutage(svc, ex, svc.breaker.lastError ?? failed.reason);
    if (mode !== 'live' && svc.config.writes === 'reject' && method !== 'GET' && method !== 'HEAD') {
      if (failed.oversized) return failed.oversized.stream();
      if (failed.reply) return send(req, res, failed.reply);
      return sendJson(req, res, 503, { error: 'understub: mocked writes disabled', reason: failed.reason },
        { 'x-understub-source': 'none', 'x-understub-match': 'write-rejected', 'x-understub-reason': failed.reason });
    }
    if (mode !== 'live') await shared?.catchUp();
    const m = mode === 'live' ? undefined : mock(svc, ex);
    // Other instances must know about a mocked write before the client can ask one of them for it.
    if (m && method !== 'GET' && method !== 'HEAD' && svc.config.writes === 'remember') await shared?.catchUp();
    if (failed.oversized) {
      if (!m) return failed.oversized.stream();
      failed.oversized.discard();
    }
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
    }, { 'x-understub-source': 'none', 'x-understub-reason': failed.reason,
      'x-understub-match': mode === 'live' ? 'live' : svc.store.find(ex.key) ? 'expired' : 'miss' });
  };

  const server = http.createServer((req, res) => {
    if (closing) res.shouldKeepAlive = false;
    handle(req, res).catch((e: Error) => {
      if (res.destroyed) return;
      log(`! ${req.method}: ${scrub.text(e.message)}`);
      if (res.headersSent) res.destroy();
      else sendJson(req, res, 500, { error: 'understub: internal error' });
    });
  });

  return {
    server,
    status,
    ready: async () => shared?.start(),
    close: async (graceMs = 0) => {
      closing = true;
      const stopped = new Promise<void>((resolve) => { server.close(() => resolve()); });
      // Connections that become idle later are closed too, instead of waiting for the client to let go.
      server.closeIdleConnections();
      const idle = setInterval(() => server.closeIdleConnections(), 50);
      const force = setTimeout(() => server.closeAllConnections(), graceMs);
      await stopped;
      clearInterval(idle);
      clearTimeout(force);
      for (const s of services) s.store.flush();
      outages.flush();
      changes.flush();
      await shared?.close();
      for (const a of Object.values(agents)) a.destroy();
    },
  };
}
