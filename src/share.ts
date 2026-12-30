import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import type { Config, ServiceConfig } from './config.ts';
import { describeRequest, isJson, parseJson, record, RECORDED_METHODS, tldFor, varyOf, type Service } from './recorder.ts';
import type { Scrubber } from './scrub.ts';
import type { Endpoint, Recording } from './store.ts';
import { isObject } from './util.ts';

type Line = { service: string } & ({ key: string; recording: Recording } | { endpoint: Endpoint });

/** Everything recorded and learned, one JSON object per line. */
export function* exportAll(services: Service[]): Generator<string> {
  for (const s of services) {
    const service = s.config.name;
    for (const r of s.store.recordings()) yield `${JSON.stringify({ service, ...r } satisfies Line)}\n`;
    for (const endpoint of s.store.listEndpoints()) yield `${JSON.stringify({ service, endpoint } satisfies Line)}\n`;
  }
}

export interface Tally {
  recordings: number;
  endpoints: number;
  skipped: Record<string, number>;
}

const skip = (t: Tally, why: string) => {
  t.skipped[why] = (t.skipped[why] ?? 0) + 1;
};

/** Copy recordings from another Understub. What is newer or better known here is kept. */
export async function pull(from: string, token: string | undefined, services: Service[], scrub: Scrubber): Promise<Tally> {
  const url = `${from.replace(/\/+$/, '').replace(/\/__understub$/, '')}/__understub/export`;
  const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: 'error' });
  if (!res.ok || !res.body) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(error ?? `${url} answered with HTTP ${res.status}`);
  }
  const tally: Tally = { recordings: 0, endpoints: 0, skipped: {} };
  const lines = createInterface({ input: Readable.fromWeb(res.body as ReadableStream), crlfDelay: Infinity });
  for await (const text of lines) {
    const line = parseJson(text) as unknown;
    if (!isObject(line)) continue;
    const store = services.find((s) => s.config.name === line.service)?.store;
    if (!store) {
      skip(tally, `service "${String(line.service).slice(0, 40)}" is not in this config`);
      continue;
    }
    const r = line.recording;
    if (isObject(r) && /^[0-9a-f]{24}$/.test(line.key) && RECORDED_METHODS.includes(r.method) && Number.isInteger(r.status)) {
      const mine = store.find(line.key);
      if (mine && mine.recordedAt >= String(r.recordedAt)) skip(tally, 'already up to date');
      else {
        const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, scrub.text(String(v))]));
        store.save(line.key, {
          recordedAt: String(r.recordedAt), method: r.method, path: String(r.path), query: String(r.query ?? ''), status: r.status, headers,
          ...(r.body !== undefined && { body: scrub.json(r.body) }),
        });
        tally.recordings++;
      }
    } else if (isObject(line.endpoint) && isObject(line.endpoint.shape) && typeof line.endpoint.template === 'string') {
      if (store.adopt(line.endpoint as Endpoint)) tally.endpoints++;
    }
  }
  return tally;
}

function belongsTo(url: URL, services: Service[], own: string[]): { svc: Service; path: string } | undefined {
  const under = (base: string) => (url.pathname === base || url.pathname.startsWith(`${base}/`) ? url.pathname.slice(base.length) || '/' : undefined);
  const baseOf = (c: ServiceConfig) => c.target!.pathname.replace(/\/+$/, '');
  if (own.includes(url.origin)) {
    for (const svc of services) {
      const path = under(svc.config.prefix);
      if (path) return { svc, path };
    }
  }
  const candidates = services.filter(({ config: c }) => [c.target, ...c.targets.values()].some((t) => t?.origin === url.origin)).sort((a, b) => baseOf(b.config).length - baseOf(a.config).length);
  for (const svc of candidates) {
    const path = under(baseOf(svc.config));
    if (path) return { svc, path };
  }
  return undefined;
}

/** Learn from a browser session saved as a HAR file ("Save all as HAR" in the network tab). */
export function importHar(text: string, config: Config, services: Service[], scrub: Scrubber): Tally {
  const har = parseJson(text.replace(/^\uFEFF/, '')) as any;
  if (!Array.isArray(har?.log?.entries)) throw new Error('this is not a HAR file (no log.entries)');
  const own = ['localhost', '127.0.0.1'].map((h) => `http://${h}:${config.port}`);
  const tally: Tally = { recordings: 0, endpoints: 0, skipped: {} };
  const before = services.reduce((n, s) => n + s.store.counts.endpoints, 0);
  for (const { request, response, startedDateTime } of har.log.entries) {
    const url = URL.canParse(request?.url) ? new URL(request.url) : undefined;
    const match = url && belongsTo(url, services, own);
    if (!url || !match) {
      skip(tally, 'not one of the configured services');
      continue;
    }
    const header = (list: any, name: string): string | undefined =>
      Array.isArray(list) ? list.find((h) => String(h?.name).toLowerCase() === name)?.value : undefined;
    const source = header(response?.headers, 'x-understub-source');
    if (source && source !== 'live') {
      skip(tally, 'was a mocked response');
      continue;
    }
    const status = Number(response?.status);
    if (!RECORDED_METHODS.includes(request.method) || !(status >= 200 && status <= 299)) {
      skip(tally, 'not a successful API call');
      continue;
    }
    const { content } = response;
    const type = header(response.headers, 'content-type') ?? content?.mimeType;
    const raw = typeof content?.text === 'string' ? (content.encoding === 'base64' ? Buffer.from(content.text, 'base64').toString('utf8') : content.text) : '';
    const body = raw && isJson(type) ? parseJson(raw) : undefined;
    if (body === undefined && (raw || Number(content?.size) > 0)) {
      skip(tally, raw ? 'not JSON' : 'saved without its content');
      continue;
    }
    const sent = Buffer.from(typeof request.postData?.text === 'string' ? request.postData.text : '');
    const sentHeader = (n: string) => header(request.headers, n);
    const { config: c } = match.svc;
    // A call straight to the service tells its country by itself.
    const tld = [...c.targets].find(([, t]) => t.origin === url.origin)?.[0] ?? tldFor(c, sentHeader);
    const ex = describeRequest(scrub, {
      method: request.method, path: match.path, search: url.search, body: sent,
      type: sentHeader('content-type') ?? request.postData?.mimeType, vary: varyOf(c, sentHeader, tld),
    });
    const at = new Date(startedDateTime);
    if ((match.svc.store.find(ex.key)?.recordedAt ?? '') > (Number.isNaN(at.getTime()) ? '' : at.toISOString())) {
      skip(tally, 'already up to date');
      continue;
    }
    const headers = Object.fromEntries((response.headers ?? []).map((h: any) => [String(h.name).toLowerCase(), String(h.value)]));
    record(match.svc, scrub, ex, { status, headers, body, at: Number.isNaN(at.getTime()) ? undefined : at.toISOString() });
    tally.recordings++;
  }
  tally.endpoints = services.reduce((n, s) => n + s.store.counts.endpoints, 0) - before;
  return tally;
}
