import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { isObject } from './util.ts';

export type Mode = 'auto' | 'live' | 'mock';

/** `remember` shows mocked writes in later reads; `fake` only answers them. */
export type Writes = 'remember' | 'fake' | 'reject';

/** What separates recordings: a request header, the domain ending ("{tld}"), or claims of a token in a header. */
export type Vary = string | { header: string; claims: string[] };

export interface ServiceConfig {
  name: string;
  /** Path prefix on the proxy, without a trailing slash. */
  prefix: string;
  target?: URL;
  /** The same service on each of the configured `tlds`, if its target has {tld} in it. */
  targets: Map<string, URL>;
  mode: Mode;
  timeoutMs: number;
  failuresToOpen: number;
  retryEveryMs: number;
  openapi?: string;
  /** Path templates for IDs that cannot be recognised automatically, e.g. /users/{username}. */
  paths: string[];
  /** What changes the response besides the request itself, e.g. a tenant ID, the country or the user. */
  vary: Vary[];
  writes: Writes;
  passthrough: string[];
  strictVary: boolean;
  maxAgeMs?: number;
}

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** A Postgres address, to share everything between several instances instead of keeping it in files. */
  database?: string;
  /** Domain endings the app runs on, such as dk and se. Fills in {tld} in targets and cors. */
  tlds: string[];
  allowLocalOrigins: boolean;
  cors: string[];
  /** Needed to change modes or download recordings when not on localhost. */
  token?: string;
  /** Tell Failstage which fields are really optional, through a response header. */
  optionalHints: boolean;
  redact: string[];
  maxBodyBytes: number;
  maxRecordings: number;
  services: ServiceConfig[];
}

export class ConfigError extends Error {}

const fail = (msg: string): never => {
  throw new ConfigError(msg);
};

const duration = (v: unknown, where: string, fallback: number): number => {
  if (v === undefined) return fallback;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(String(v));
  const ms = m ? Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[(m[2] ?? 'ms') as 'ms' | 's' | 'm' | 'h' | 'd'] : 0;
  return Number.isFinite(ms) && ms > 0 ? ms : fail(`${where}: expected a duration such as 500ms or 3s, got "${v}"`);
};

const integer = (v: unknown, where: string, fallback: number, min = 1): number => {
  if (v === undefined) return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= min ? n : fail(`${where}: expected a whole number of at least ${min}, got "${v}"`);
};

const strings = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : fail(`${where}: expected a list of strings`);
};

const varyList = (v: unknown, where: string, follows: boolean): Vary[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return fail(`${where}: expected a list`);
  return v.map((x): Vary => {
    if (x === '{tld}') return follows ? x : fail(`${where}: "{tld}" needs a target with {tld} in it`);
    if (typeof x === 'string') return x.toLowerCase();
    if (!isObject(x) || typeof x.header !== 'string') return fail(`${where}: expected header names, "{tld}" (in quotes), or { header, claims }`);
    onlyKeys(x, ['header', 'claims'], where);
    const claims = strings(x.claims, `${where}.claims`);
    return claims.length ? { header: x.header.toLowerCase(), claims } : fail(`${where}.claims: list at least one claim, such as sub`);
  });
};

const onlyKeys = (obj: object, allowed: string[], where: string) => {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) fail(`${where}: unknown setting "${k}" (expected one of: ${allowed.join(', ')})`);
  }
};

export function parseConfig(raw: unknown, baseDir: string): Config {
  if (!isObject(raw)) return fail('config must be a YAML mapping with a "services" section');
  onlyKeys(raw, ['host', 'port', 'dataDir', 'database', 'tlds', 'cors', 'allowLocalOrigins', 'token', 'optionalHints', 'redact', 'maxBodyBytes', 'maxRecordings', 'services'], 'config');
  if (!isObject(raw.services) || !Object.keys(raw.services).length) return fail('config: define at least one service');

  if (raw.allowLocalOrigins !== undefined && typeof raw.allowLocalOrigins !== 'boolean') {
    fail('allowLocalOrigins: expected true or false');
  }
  const cors = strings(raw.cors, 'cors');
  if (raw.allowLocalOrigins === false && cors.includes('*')) fail('cors: list exact origins when allowLocalOrigins is false');
  const tlds = strings(raw.tlds, 'tlds').map((t) => t.toLowerCase().replace(/^\./, ''));
  for (const t of tlds) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(t)) fail(`tlds: "${t}" is not a domain ending such as dk or co.uk`);

  const services = Object.entries(raw.services).map(([name, s]): ServiceConfig => {
    const at = `services.${name}`;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) fail(`${at}: use only letters, digits, "-" and "_" in names`);
    if (!isObject(s)) return fail(`${at}: expected a mapping`);
    onlyKeys(s, ['target', 'mode', 'prefix', 'timeout', 'failures', 'retryEvery', 'openapi', 'paths', 'vary', 'writes', 'strictVary', 'passthrough', 'maxAge'], at);

    const mode: Mode = s.mode ?? 'auto';
    if (!['auto', 'live', 'mock'].includes(mode)) fail(`${at}.mode: expected auto, live or mock, got "${mode}"`);
    const writes: Writes = s.writes ?? 'remember';
    if (!['remember', 'fake', 'reject'].includes(writes)) fail(`${at}.writes: expected remember, fake or reject, got "${writes}"`);
    let target: URL | undefined;
    const targets = new Map<string, URL>();
    if (s.target) {
      const address = String(s.target);
      const follows = address.includes('{tld}');
      if (follows && !tlds.length) fail(`${at}.target: list the possible values of {tld} under "tlds"`);
      for (const tld of follows ? tlds : ['']) {
        const one = address.replaceAll('{tld}', tld);
        if (!URL.canParse(one)) fail(`${at}.target: invalid URL`);
        const url = new URL(one);
        if (!/^https?:$/.test(url.protocol)) fail(`${at}.target: must be http or https`);
        if (url.username || url.password || url.search || url.hash) fail(`${at}.target: omit credentials, query and fragment`);
        target ??= url;
        if (follows) targets.set(tld, url);
      }
    } else if (mode !== 'mock') fail(`${at}: "target" is required unless mode is mock`);

    const vary = varyList(s.vary, `${at}.vary`, targets.size > 0);
    if (s.strictVary !== undefined && typeof s.strictVary !== 'boolean') fail(`${at}.strictVary: expected true or false`);
    if (s.strictVary && !vary.some((v) => v !== '{tld}')) fail(`${at}.strictVary: include an identity header in vary`);
    for (const v of vary) {
      if (v !== '{tld}' && !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(typeof v === 'string' ? v : v.header)) {
        fail(`${at}.vary: expected a valid header name`);
      }
    }
    const passthrough = strings(s.passthrough, `${at}.passthrough`).map((path) => {
      if (!target || !path.startsWith('/') || /[?#%*\\]|\/\/|\/\.{1,2}(\/|$)/.test(path)) {
        fail(`${at}.passthrough: use a target and literal path prefixes such as /auth`);
      }
      return path.replace(/\/$/, '') || '/';
    });
    const prefix = String(s.prefix ?? `/${name}`).replace(/\/+$/, '');
    if (prefix && !prefix.startsWith('/')) fail(`${at}.prefix: must start with "/"`);
    return {
      name, prefix, target, targets, mode, writes,
      timeoutMs: duration(s.timeout, `${at}.timeout`, 3000),
      failuresToOpen: integer(s.failures, `${at}.failures`, 3),
      retryEveryMs: duration(s.retryEvery, `${at}.retryEvery`, 10_000),
      openapi: s.openapi === undefined ? undefined : resolve(baseDir, String(s.openapi)),
      paths: strings(s.paths, `${at}.paths`),
      vary, passthrough, strictVary: s.strictVary === true,
      maxAgeMs: s.maxAge === undefined ? undefined : duration(s.maxAge, `${at}.maxAge`, 0),
    };
  });

  if (raw.token !== undefined && (typeof raw.token !== 'string' || raw.token.length < 16)) {
    fail('token: use a text of at least 16 characters, for example from "openssl rand -hex 16"');
  }
  const database = raw.database ?? (process.env.UNDERSTUB_DATABASE_URL || undefined);
  // The address holds a password, so it is not repeated in the message.
  if (database !== undefined && !(typeof database === 'string' && /^postgres(ql)?:\/\//.test(database) && URL.canParse(database))) {
    fail('database: expected an address such as postgres://user:password@host:5432/name (special characters in the password must be URL-encoded)');
  }
  const seen = new Map<string, string>();
  for (const s of services) {
    if (seen.has(s.prefix)) fail(`services ${seen.get(s.prefix)} and ${s.name} share the prefix "${s.prefix}"`);
    seen.set(s.prefix, s.name);
  }
  return {
    host: raw.host ?? '127.0.0.1',
    port: integer(raw.port, 'port', 4010, 0),
    dataDir: resolve(baseDir, process.env.UNDERSTUB_DATA_DIR || (raw.dataDir ?? '.understub')),
    database,
    token: raw.token,
    optionalHints: raw.optionalHints === true,
    tlds,
    allowLocalOrigins: raw.allowLocalOrigins !== false,
    cors: cors.flatMap((o) => (o.includes('{tld}') ? tlds.map((t) => o.replaceAll('{tld}', t)) : [o])),
    redact: strings(raw.redact, 'redact'),
    maxBodyBytes: integer(raw.maxBodyBytes, 'maxBodyBytes', 10 * 1024 * 1024),
    maxRecordings: integer(raw.maxRecordings, 'maxRecordings', 5000),
    services,
  };
}

export function loadConfig(file: string): Config {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return fail(`cannot read ${file} (run "understub init" to create one)`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    return fail(`${file}: ${(e as Error).message}`);
  }
  // Expand ${VAR} in values after parsing, so comments and env contents cannot alter the YAML.
  const expand = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return v.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] ?? fail(`${file}: environment variable ${k} is not set`));
    }
    if (Array.isArray(v)) return v.map(expand);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
    return v;
  };
  return parseConfig(expand(raw), dirname(resolve(file)));
}
