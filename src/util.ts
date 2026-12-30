import { createHash } from 'node:crypto';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const isJsonObject = (v: Json | undefined): v is JsonObject => isObject(v);

/** The name in a Host header, without the port. */
export const hostName = (host = '') => host.replace(/:\d+$/, '').toLowerCase();

export const sha256 = (...parts: (string | Buffer)[]): string => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};

/** Stable 32-bit seed from any number of parts. */
export const seedOf = (...parts: (string | number)[]): number =>
  parseInt(sha256(...parts.map(String)).slice(0, 8), 16);

/** Deterministic number in [0, 1). */
export const roll = (...parts: (string | number)[]): number => seedOf(...parts) / 2 ** 32;

/** JSON with sorted object keys, so equal bodies hash equally. */
export const canonical = (v: Json): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k]!)}`).join(',')}}`;
  }
  return JSON.stringify(v);
};
