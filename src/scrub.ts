import { isObject, type Json } from './util.ts';

export const REDACTED = '[redacted]';

const SECRET_KEY =
  /(token|password|passwd|passphrase|secret|apikey|accesskey|secretkey|privatekey|signingkey|sessionid|jwt|credentials?|authorization|cookies?)$/;
// Pagination cursors are often called tokens, and replay needs them intact.
const NOT_SECRET = /(page|next|cursor|continuation|sync)token$/;
const SECRET_QUERY = /^(sig|signature|xamzsignature|xamzcredential|auth|code|key)$/;

const SECRET_VALUES = [
  /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g, // JWT
  /\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)[-_][\w-]{8,}/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[\w-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export interface Scrubber {
  json(v: Json): Json;
  text(s: string): string;
  /** Sorted query string with secret values redacted, without the leading "?". */
  query(q: string): string;
}

export function createScrubber(extraFields: string[] = []): Scrubber {
  const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
  const extra = new Set(extraFields.map(norm));
  const isSecret = (key: string) => {
    const k = norm(key);
    return extra.has(k) || (SECRET_KEY.test(k) && !NOT_SECRET.test(k));
  };

  const text = (s: string): string => {
    for (const re of SECRET_VALUES) s = s.replace(re, REDACTED);
    return s.replace(/([?&])([^=&#\s]+)=([^&#\s"']+)/g, (all, sep, k) =>
      isSecret(k) || SECRET_QUERY.test(norm(k)) ? `${sep}${k}=${REDACTED}` : all);
  };

  const wipe = (v: Json): Json => {
    if (typeof v === 'string') return REDACTED;
    if (typeof v === 'number') return 0;
    if (Array.isArray(v)) return v.map(wipe);
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wipe(x)]));
    return v; // null and booleans (e.g. hasPassword) reveal nothing
  };

  const json = (v: Json): Json => {
    if (typeof v === 'string') return text(v);
    if (Array.isArray(v)) return v.map(json);
    if (isObject(v)) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, isSecret(k) ? wipe(x) : json(x)]));
    }
    return v;
  };

  const query = (q: string): string => {
    const p = new URLSearchParams(q);
    for (const k of new Set(p.keys())) {
      if (isSecret(k) || SECRET_QUERY.test(norm(k))) p.set(k, REDACTED);
    }
    p.sort();
    return p.toString();
  };

  return { json, text, query };
}
