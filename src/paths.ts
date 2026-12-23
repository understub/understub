const ID_SEGMENTS = [
  /^\d+$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^[0-9a-f]{16,}$/i, // ObjectId and hashes
  /^[0-9A-HJKMNP-TV-Z]{26}$/, // ULID
  /^\d{4}-\d{2}-\d{2}$/,
  /^[A-Za-z]{1,8}[-_](?=\w*\d)\w+$/, // ORD-1042, cus_9f8a
];

export const looksLikeId = (s: string): boolean => ID_SEGMENTS.some((re) => re.test(s));

export interface PathMatch {
  template: string;
  params: Record<string, string>;
}

const split = (p: string) => p.split('/').filter(Boolean);

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Match a path against templates such as /orders/{id}; literal segments win over parameters. */
export function matchTemplate(path: string, templates: Iterable<string>): PathMatch | undefined {
  const segs = split(path);
  let best: { m: PathMatch; rank: string } | undefined;
  for (const template of templates) {
    const parts = split(template);
    if (parts.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let rank = '';
    const ok = parts.every((part, i) => {
      const name = /^\{(.+)\}$/.exec(part)?.[1];
      rank += name ? '1' : '0';
      if (name) params[name] = decode(segs[i]!);
      return name !== undefined || part === segs[i];
    });
    if (ok && (!best || rank < best.rank)) best = { m: { template, params }, rank };
  }
  return best?.m;
}

/** Infer a template by replacing ID-like segments: /orders/42/items -> /orders/{orderId}/items. */
export function inferTemplate(path: string, hints: string[] = []): PathMatch {
  const hinted = matchTemplate(path, hints);
  if (hinted) return hinted;
  const params: Record<string, string> = {};
  const segs = split(path);
  const out = segs.map((seg, i) => {
    const value = decode(seg);
    if (!looksLikeId(value)) return seg;
    const prev = (segs[i - 1] ?? '').replace(/[^A-Za-z0-9]/g, '');
    const singular = prev.replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');
    const base = singular && !looksLikeId(prev) ? `${singular}Id` : 'id';
    let name = base;
    for (let n = 2; Object.hasOwn(params, name); n++) name = `${base}${n}`;
    params[name] = value;
    return `{${name}}`;
  });
  return { template: `/${out.join('/')}`, params };
}
