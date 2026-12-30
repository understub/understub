import { join } from 'node:path';
import { Breaker } from './breaker.ts';
import type { Config, Mode, ServiceConfig } from './config.ts';
import { compareToSchema, type Difference } from './drift.ts';
import { Journal } from './journal.ts';
import { Memory } from './memory.ts';
import { OpenApi } from './openapi.ts';
import type { Scrubber } from './scrub.ts';
import { Store } from './store.ts';
import { canonical, hostName, isObject, sha256, type Json } from './util.ts';

export const RECORDED_HEADERS = /^(content-type|content-language|link|location|x-(total|page|per-page|pagination).*)$/;
export const RECORDED_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export interface Outage {
  service: string;
  startedAt: string;
  /** Null while it lasts, or if Understub stopped before it ended. */
  endedAt: string | null;
  reason: string;
  /** Endpoints that were asked for meanwhile, such as "GET /orders/{orderId}". */
  endpoints: string[];
}

export interface Change extends Difference {
  service: string;
  endpoint: string;
  source: 'spec' | 'earlier responses';
  firstSeen: string;
  lastSeen: string;
}

export interface Service {
  config: ServiceConfig;
  /** Starts as configured, and can be changed on the status page. */
  mode: Mode;
  breaker: Breaker;
  store: Store;
  memory: Memory;
  openapi?: OpenApi;
}

export interface Exchange {
  method: string;
  /** Path below the service prefix, always starting with "/". */
  path: string;
  /** Raw query including "?", or empty. */
  search: string;
  query: string;
  body: Buffer;
  json?: Json;
  key: string;
  /** The values that `vary` asks for. Holds secrets, so only hashes of it may be stored. */
  vary: string;
  /** Separates tenants or users, as set by `vary`. */
  scope: string;
}

export const createServices = (config: Config): Service[] =>
  config.services
    .map((c) => ({
      config: c,
      mode: c.mode,
      breaker: new Breaker(c.failuresToOpen, c.retryEveryMs),
      store: new Store(config.dataDir, c.name, c.paths, config.maxRecordings, c.maxAgeMs),
      memory: new Memory(),
      openapi: c.openapi ? new OpenApi(c.openapi) : undefined,
    }))
    .sort((a, b) => b.config.prefix.length - a.config.prefix.length);

export const outageJournal = (config: Config) => new Journal<Outage>(join(config.dataDir, 'outages.json'));
export const changeJournal = (config: Config) => new Journal<Change>(join(config.dataDir, 'changes.json'));

export const parseJson = (b: Buffer | string): Json | undefined => {
  try {
    return JSON.parse(b.toString());
  } catch {
    return undefined;
  }
};

export const isJson = (type: string | undefined) => /[/+]json\b/i.test(type ?? '');

type Header = (name: string) => string | undefined;

/** The domain ending of the page. Only listed endings count, so a request cannot pick any other address. */
export function tldFor(c: ServiceConfig, header: Header): string | undefined {
  const nameOf = (url: string | undefined) => (url && URL.canParse(url) ? new URL(url).hostname : '');
  // The longest one first, so that co.uk wins over uk.
  const tlds = [...c.targets.keys()].sort((a, b) => b.length - a.length);
  for (const name of [nameOf(header('origin')), hostName(header('x-forwarded-host')?.split(',')[0]), hostName(header('host')), nameOf(header('referer'))]) {
    const tld = tlds.find((t) => name.endsWith(`.${t}`));
    if (tld) return tld;
  }
  return c.targets.keys().next().value;
}

/** Claims of a JWT, by dotted path. The signature is not checked: this only picks a recording. */
function claimsOf(token: string, paths: string[], strict: boolean): string | undefined {
  const payload = parseJson(Buffer.from(token.split(' ').at(-1)!.split('.')[1] ?? '', 'base64url'));
  const values = paths.map((p) => {
    const v = p.split('.').reduce<unknown>((o, k) => (isObject(o) && Object.hasOwn(o, k) ? o[k] : undefined), payload);
    return typeof v === 'string' || typeof v === 'number' ? v : null;
  });
  if (strict && values.some((v) => v === null || v === '')) return undefined;
  return values.some((v) => v !== null) ? JSON.stringify(values) : undefined;
}

export function varyOf(c: ServiceConfig, header: Header, tld: string | undefined): string | undefined {
  const values: string[] = [];
  for (const v of c.vary) {
    if (v === '{tld}') {
      values.push(`${v}=${tld}`);
      continue;
    }
    const name = typeof v === 'string' ? v : v.header;
    const sent = header(name) ?? '';
    if (c.strictVary && !sent.trim()) return undefined;
    if (typeof v === 'string') values.push(`${name}=${sent}`);
    else {
      const claims = claimsOf(sent, v.claims, c.strictVary);
      if (c.strictVary && claims === undefined) return undefined;
      values.push(claims === undefined ? `${name}=${sent}` : `${name} ${JSON.stringify(v.claims)}=${claims}`);
    }
  }
  return (c.strictVary ? 'strict\n' : '') + values.join('\n');
}

/** Match complete path segments. Ambiguous encoding is safer to leave unrecorded. */
export function passesThrough(c: ServiceConfig, path: string): boolean {
  if (!c.passthrough.length) return false;
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { return true; }
  if (/[\\%?#;]|\/\/|\/\.{1,2}(\/|$)/.test(decoded)) return true;
  const lower = decoded.toLowerCase();
  return c.passthrough.some((p) => p === '/' || lower === p.toLowerCase() || lower.startsWith(p.toLowerCase() + '/'));
}

export function describeRequest(
  scrub: Scrubber,
  r: { method: string; path: string; search: string; body: Buffer; type: string | undefined; vary: string },
): Exchange {
  const query = scrub.query(r.search);
  const json = r.body.length && isJson(r.type) ? parseJson(r.body) : undefined;
  // Secrets are removed before hashing, so rotating tokens still match a recording.
  const bodyKey = json === undefined ? r.body : canonical(scrub.json(json));
  const key = sha256(r.method === 'HEAD' ? 'GET' : r.method, r.path, query, bodyKey, r.vary).slice(0, 24);
  return { method: r.method, path: r.path, search: r.search, query, body: r.body, json, key, vary: r.vary, scope: sha256(r.vary).slice(0, 12) };
}

/** Store a successful response and learn from it. Returns how it differs from the spec or from earlier ones. */
export function record(
  svc: Service,
  scrub: Scrubber,
  ex: Exchange,
  response: { status: number; headers: Record<string, string>; body: Json | undefined; at?: string },
): (Difference & { source: Change['source'] })[] {
  const { status } = response;
  const body = response.body === undefined ? undefined : scrub.json(response.body);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(response.headers)) {
    if (RECORDED_HEADERS.test(k) && v) headers[k] = scrub.text(rebase(svc.config, k, v));
  }
  const path = scrub.text(ex.path);
  const recordedAt = response.at ?? new Date().toISOString();
  // Seeing the same response again teaches nothing, and would make its fields look more certain.
  if (!svc.store.save(ex.key, { recordedAt, method: ex.method, path, query: ex.query, status, headers, body })) return [];
  const learned = svc.config.strictVary ? [] : svc.store.learn(ex.method, path, status, body).map((d) => ({ ...d, source: 'earlier responses' as const }));
  const op = body === undefined ? undefined : svc.openapi?.match(ex.method, ex.path);
  if (!op?.schema || op.status !== status) return learned;
  return [...compareToSchema(op.schema, body!, op.doc).map((d) => ({ ...d, source: 'spec' as const })), ...learned];
}

/** Point redirects and pagination links that lead to the target back through the proxy. */
export function rebase(c: ServiceConfig, header: string, value: string): string {
  if (!c.target || (header !== 'location' && header !== 'link')) return value;
  for (const target of c.targets.size ? c.targets.values() : [c.target]) value = rebaseFrom(target, c, header, value);
  return value;
}

function rebaseFrom(target: URL, c: ServiceConfig, header: string, value: string): string {
  const base = target.pathname.replace(/\/+$/, '');
  const absolute = target.origin + base;
  if (header === 'link') return value.replaceAll(`<${absolute}/`, `<${c.prefix}/`).replaceAll(`<${base}/`, `<${c.prefix}/`);
  if (value === absolute || value.startsWith(`${absolute}/`)) return c.prefix + value.slice(absolute.length);
  if (value.startsWith('/') && !value.startsWith('//') && value.startsWith(`${base}/`)) return c.prefix + value.slice(base.length);
  return value;
}
