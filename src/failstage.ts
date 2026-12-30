import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ConfigError } from './config.ts';
import { passesThrough, type Outage, type Service } from './recorder.ts';
import { isObject } from './util.ts';

/** Works with Failstage (https://failstage.com), which simulates outages to show what they break. */

const toPattern = (template: string) => template.replace(/\{[^}]+\}/g, ':id');

type Fault = string | { type: string; status: number };

const faultOf = (reason: string): Fault => {
  const status = Number(/^HTTP (\d{3})/.exec(reason)?.[1]);
  if (status) return { type: 'http', status };
  return reason.startsWith('timeout') ? 'hang' : 'down';
};

const label = (f: Fault) => (typeof f === 'string' ? { hang: 'stops answering', down: 'is unreachable' }[f]! : `answers with HTTP ${f.status}`);

/** What the page's own requests look like: through Understub, or straight to the service. */
export type AddressOf = (svc: Service, pattern: string) => string;

export const throughUnderstub = (origin: string): AddressOf => (svc, pattern) => origin + svc.config.prefix + pattern;
const addressOf = (u: URL) => u.origin + u.pathname.replace(/\/+$/, '');
export const direct: AddressOf = (svc, pattern) =>
  svc.config.target ? addressOf(svc.config.target) + pattern : `http://unknown${pattern}`;

export interface Scenario {
  name: string;
  targets: string[];
  fault: Fault;
}

/** One scenario for each way a service really failed. Names stay the same, so Failstage can compare runs. */
export function scenariosFrom(outages: Outage[], services: Service[], address: AddressOf): Scenario[] {
  const byName = new Map<string, Scenario>();
  for (const o of outages) {
    const svc = services.find((s) => s.config.name === o.service);
    if (!svc || !o.endpoints.length) continue;
    const fault = faultOf(o.reason);
    const name = `Real outage: ${o.service} ${label(fault)}`;
    const s = byName.get(name) ?? { name, targets: [], fault };
    byName.set(name, s);
    for (const e of o.endpoints) {
      const [method, template] = e.split(' ') as [string, string];
      const target = `${method === 'HEAD' ? 'GET' : method} ${address(svc, toPattern(template))}`;
      if (!s.targets.includes(target)) s.targets.push(target);
    }
  }
  return [...byName.values()];
}

/** Add scenarios to a Failstage config, leaving what is already there alone. */
export function writeScenarios(file: string, scenarios: Scenario[]): { added: number; updated: number } {
  let config: Record<string, any> = { command: ['npx', 'playwright', 'test'], scenarios: [] };
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new ConfigError(`${file}: ${(e as Error).message}`);
    }
    if (!isObject(config) || !Array.isArray(config.scenarios ??= [])) throw new ConfigError(`${file} is not a Failstage config`);
  }
  let added = 0;
  let updated = 0;
  for (const s of scenarios) {
    const known = config.scenarios.find((x: any) => x?.name === s.name);
    if (!known) {
      config.scenarios.push(s);
      added++;
    } else if (Array.isArray(known.targets)) {
      const missing = s.targets.filter((t) => !known.targets.includes(t));
      if (missing.length) updated++;
      known.targets.push(...missing);
    }
  }
  if (added || updated) writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  return { added, updated };
}

/** The same rule Failstage uses to spot IDs. Others need a pattern in its script tag. */
const failstageSeesId = (s: string) =>
  /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || s.includes('@') ||
  (/^[0-9a-f]{8,}$/i.test(s) && /\d/.test(s)) || (s.length >= 16 && /\d/.test(s) && /[a-z]/i.test(s)) || s.length > 40;

/** Patterns for `data-routes`, for IDs such as ORD-1042 that Failstage would take for fixed names. */
export function patternsNeeded(services: Service[], address: AddressOf): string[] {
  const out = new Set<string>();
  for (const svc of services) {
    for (const { recording } of svc.store.recordings()) {
      const template = svc.store.templateOf(recording.path).split('/');
      const path = recording.path.split('/');
      if (template.some((t, i) => t.startsWith('{') && !failstageSeesId(path[i] ?? ''))) {
        out.add(new URL(address(svc, toPattern(template.join('/')))).pathname);
      }
    }
  }
  return [...out];
}

interface FailstageEndpoint {
  method: string;
  origin: string;
  path: string;
  calls: number;
  score: number;
  routes: { route: string }[];
}

export interface Uncovered {
  endpoint: string;
  service: string | null;
  /** Page visits out of 100 that lose something if it fails. */
  score: number;
  pages: string[];
}

export async function fetchEndpoints(server: string, token: string): Promise<FailstageEndpoint[]> {
  const url = new URL(server);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new ConfigError('the Failstage address must start with https://, or the token could be read on the way');
  }
  const res = await fetch(`${server.replace(/\/+$/, '')}/api/projects/current/overview`, {
    headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; endpoints?: FailstageEndpoint[] };
  if (!res.ok || !Array.isArray(body.endpoints)) throw new Error(`Failstage answered: ${body.error ?? `HTTP ${res.status}`}`);
  return body.endpoints;
}

const samePath = (theirs: string, ours: string) => {
  const a = theirs.split('/').filter(Boolean);
  const b = ours.split('/').filter(Boolean);
  return a.length === b.length && b.every((part, i) => part.startsWith('{') || part === a[i]);
};

/** Which endpoints that pages use have no stand-in yet, most important first. */
export function findUncovered(endpoints: FailstageEndpoint[], services: Service[], understub: string): { covered: number; uncovered: Uncovered[] } {
  const uncovered: Uncovered[] = [];
  let covered = 0;
  for (const e of endpoints) {
    const match = services.flatMap((svc) => {
      const bases = [understub + svc.config.prefix, ...[svc.config.target, ...svc.config.targets.values()].flatMap((t) => (t ? [addressOf(t)] : []))];
      const full = e.origin + e.path;
      const base = bases.find((b) => full === b || full.startsWith(`${b}/`));
      return base === undefined ? [] : [{ svc, path: full.slice(base.length) || '/', length: base.length }];
    }).sort((a, b) => b.length - a.length)[0];
    const known = match && !passesThrough(match.svc.config, match.path) &&
      !(match.svc.config.writes === 'reject' && !['GET', 'HEAD'].includes(e.method)) && (
      !match.svc.config.strictVary && match.svc.store.listEndpoints().some((x) => x.method === e.method && samePath(match.path, x.template)) ||
      match.svc.openapi?.match(e.method, match.path));
    if (known) covered++;
    else uncovered.push({ endpoint: `${e.method} ${e.origin}${e.path}`, service: match?.svc.config.name ?? null, score: e.score, pages: e.routes.map((r) => r.route) });
  }
  return { covered, uncovered: uncovered.sort((a, b) => b.score - a.score) };
}
