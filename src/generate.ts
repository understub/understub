import { base, en, Faker } from '@faker-js/faker';
import type { Schema } from './shape.ts';
import { isObject, roll, seedOf, type Json, type JsonObject } from './util.ts';

export interface GenerateOptions {
  seed: number;
  /** Document that "#/..." references point into. */
  doc?: unknown;
  /** Values that must appear at given body paths, e.g. { "data.id": "42" }. */
  links?: Record<string, string>;
  /** Page size asked for by the client. */
  limit?: number;
}

interface Ctx extends GenerateOptions {
  faker: Faker;
}

interface At {
  name: string;
  parent: string;
  path: string;
  seed: number;
  refs: string[];
}

export const ID_KEYS = ['id', '_id', 'uuid'];
// Endless "next page" values would trap clients that fetch every page.
const HAS_MORE = /^has_?(more|next(_?page)?)$/i;
const NEXT_PAGE = /^next(_?(page|cursor|token|url|link|page_?token))?$/i;
const PERSON = /user|customer|person|author|owner|contact|employee|member|assignee|patient|driver/i;
const EPOCH = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;

export function generate(schema: Schema, opts: GenerateOptions): Json {
  const faker = new Faker({ locale: [en, base] });
  const ctx: Ctx = { ...opts, faker };
  return gen(schema, ctx, { name: '', parent: '', path: '', seed: opts.seed, refs: [] }) ?? null;
}

function lookup(doc: unknown, ref: string): Schema {
  let cur: any = doc;
  for (const part of ref.replace(/^#\/?/, '').split('/').filter(Boolean)) {
    const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
    cur = cur && typeof cur === 'object' && Object.hasOwn(cur, key) ? cur[key] : undefined;
  }
  return isObject(cur) ? cur : {};
}

/** Follow $ref, merge allOf and choose a oneOf/anyOf branch. Undefined means a cycle was cut. */
export function resolveSchema(schema: Schema, doc: unknown, refs: string[] = [], pick = 0): { schema: Schema; refs: string[] } | undefined {
  for (let hops = 0; typeof schema?.$ref === 'string'; hops++) {
    const ref: string = schema.$ref;
    if (hops > 20 || refs.filter((r) => r === ref).length >= 2) return undefined;
    refs = [...refs, ref];
    schema = lookup(doc, ref);
  }
  if (!isObject(schema)) return { schema: {}, refs };
  if (Array.isArray(schema.allOf)) {
    const { allOf, ...rest } = schema;
    let merged: Schema = rest;
    for (const part of allOf) {
      const r = resolveSchema(part, doc, refs, pick);
      if (!r) return undefined;
      refs = r.refs;
      merged = {
        ...r.schema, ...merged,
        ...((r.schema.properties || merged.properties) && { properties: { ...r.schema.properties, ...merged.properties } }),
        ...((r.schema.required || merged.required) && { required: [...(r.schema.required ?? []), ...(merged.required ?? [])] }),
      };
    }
    schema = merged;
  }
  const options: unknown = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(options) && options.length) {
    const { oneOf: _o, anyOf: _a, ...rest } = schema;
    const real = options.filter((o) => o?.type !== 'null');
    // Try each branch, so a recursive one does not rule out a finite one.
    for (let i = 0; i < real.length; i++) {
      const r = resolveSchema({ allOf: [real[(i + Math.floor(pick * real.length)) % real.length]], ...rest }, doc, refs, pick);
      if (r) return r;
    }
    return real.length ? undefined : { schema: { type: 'null' }, refs };
  }
  return { schema, refs };
}

export const typeOf = (s: Schema): string | undefined => {
  const t = Array.isArray(s.type) ? (s.type.find((x: string) => x !== 'null') ?? 'null') : s.type;
  if (t) return t;
  if (s.properties || s.additionalProperties) return 'object';
  if (s.items) return 'array';
  if (s.format || s.pattern) return 'string';
  return undefined;
};

const nullable = (s: Schema) => s.nullable === true || (Array.isArray(s.type) && s.type.includes('null')) || s['x-null'] > 0;

const pickFrom = <T>(list: T[], seed: number): T => list[Math.floor(roll(seed, 'pick') * list.length)]!;

function gen(raw: Schema, ctx: Ctx, at: At): Json | undefined {
  const resolved = resolveSchema(raw, ctx.doc, at.refs, roll(at.seed, 'branch'));
  if (!resolved) return undefined;
  const s = resolved.schema;
  at = { ...at, refs: resolved.refs };

  const type = typeOf(s);
  const linked = ctx.links && Object.hasOwn(ctx.links, at.path) ? ctx.links[at.path] : undefined;
  if (linked !== undefined && type !== 'object' && type !== 'array') {
    if (type !== 'integer' && type !== 'number') return linked;
    if (linked.trim() && Number.isFinite(Number(linked))) return Number(linked);
  }
  if (HAS_MORE.test(at.name) && type === 'boolean') return false;
  if (NEXT_PAGE.test(at.name) && type !== 'object' && nullable(s)) return null;
  if (s.const !== undefined) return s.const;
  if (Array.isArray(s.enum) && s.enum.length) return pickFrom(s.enum, at.seed);
  if (s['x-null'] && roll(at.seed, 'null') < s['x-null']) return null;

  switch (type) {
    case 'object': return genObject(s, ctx, at);
    case 'array': return genArray(s, ctx, at);
    case 'boolean': return roll(at.seed, 'bool') < (s['x-true'] ?? 0.5);
    case 'integer':
    case 'number': return genNumber(s, at, type === 'integer');
    case 'string': return genString(s, ctx, at);
    case 'null': return null;
    default: return s.example ?? s.examples?.[0] ?? s.default ?? null;
  }
}

function genObject(s: Schema, ctx: Ctx, at: At): Json {
  const out: JsonObject = {};
  const props: Record<string, Schema> = s.properties ?? {};
  const required = new Set<string>(s.required ?? []);
  const child = (k: string, schema: Schema, seed: number) =>
    gen(schema, ctx, { name: k, parent: at.name || at.parent, path: at.path ? `${at.path}.${k}` : k, seed: seedOf(seed, k), refs: at.refs });

  // Seed everything else from the ID, so the same entity looks alike wherever it appears.
  let seed = at.seed;
  const idKey = ID_KEYS.find((k) => Object.hasOwn(props, k));
  let id: Json | undefined;
  if (idKey) {
    id = child(idKey, props[idKey]!, seed);
    if (id !== undefined && id !== null) seed = seedOf('entity', String(id));
  }
  for (const [k, p] of Object.entries(props)) {
    if (p?.writeOnly) continue;
    if (k === idKey) {
      if (id !== undefined) out[k] = id;
      continue;
    }
    if (p?.['x-presence'] < 1 && roll(seed, k, 'present') >= p['x-presence']) continue;
    const v = child(k, p, seed);
    if (v !== undefined) out[k] = v;
    else if (required.has(k)) out[k] = null; // a recursive reference had to end somewhere
  }
  if (isObject(s.additionalProperties)) {
    const keys: string[] = s['x-keys'] ?? (Object.keys(props).length ? [] : ['key1', 'key2']);
    for (const k of keys.slice(0, 5)) {
      const v = child(k, s.additionalProperties, seed);
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function genArray(s: Schema, ctx: Ctx, at: At): Json {
  const min = s.minItems ?? Math.min(3, s.maxItems ?? 3);
  const max = Math.max(min, Math.min(s.maxItems ?? Math.max(5, min), Math.max(25, min)));
  let count = min + Math.floor(roll(at.seed, 'count') * (max - min + 1));
  const topLevel = at.path.split('.').length <= 1;
  if (topLevel && ctx.limit !== undefined) count = Math.min(count, ctx.limit);
  count = Math.min(count, 1000);

  const out: Json[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < count; i++) {
    let item: Json | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      item = gen(s.items ?? {}, ctx, { name: at.name, parent: at.parent, path: at.path ? `${at.path}.*` : '*', seed: seedOf(at.seed, i, attempt), refs: at.refs });
      const idKey = isObject(item) ? ID_KEYS.find((k) => Object.hasOwn(item as object, k)) : undefined;
      if (!idKey) break;
      const id = String((item as JsonObject)[idKey]);
      if (!ids.has(id)) {
        ids.add(id);
        break;
      }
    }
    if (item === undefined) break;
    out.push(item);
  }
  return out;
}

const isIdName = (name: string) => /^_?id$|[a-z]Id$|_id$|uuid$/.test(name);

function genNumber(s: Schema, at: At, integer: boolean): number {
  if (s.example !== undefined && !isIdName(at.name) && s.minimum === undefined) return Number(s.example);
  const n = at.name;
  let [lo, hi] = isIdName(n) ? [1000, 99_999]
    : /price|amount|total|cost|balance|revenue|salary/i.test(n) ? [5, 500]
    : /quantity|qty|count/i.test(n) ? [1, 10]
    : /percent|rate|score/i.test(n) ? [0, 100]
    : /^age$/i.test(n) ? [18, 80]
    : /^lat(itude)?$/i.test(n) ? [-60, 60]
    : /^(lng|lon|longitude)$/i.test(n) ? [-180, 180]
    : /^year$/i.test(n) ? [2020, 2026]
    : [1, 1000];
  // Exclusive bounds are numbers in OpenAPI 3.1 and booleans in 3.0.
  const step = integer ? 1 : 0.01;
  const min = typeof s.exclusiveMinimum === 'number' ? s.exclusiveMinimum + step
    : s.minimum !== undefined ? s.minimum + (s.exclusiveMinimum === true ? step : 0) : undefined;
  const max = typeof s.exclusiveMaximum === 'number' ? s.exclusiveMaximum - step
    : s.maximum !== undefined ? s.maximum - (s.exclusiveMaximum === true ? step : 0) : undefined;
  if (min !== undefined && max !== undefined) [lo, hi] = [min, max];
  else if (min !== undefined) [lo, hi] = [Math.max(lo, min), Math.max(hi, min + 1000)];
  else if (max !== undefined) [lo, hi] = [Math.min(lo, max), Math.min(hi, max)];
  // Learned IDs need room beyond the few values seen, or lists would repeat them.
  if (n === 'id' && s['x-decimals'] !== undefined) hi = Math.max(hi, lo + 1000);

  const mult = s.multipleOf > 0 ? s.multipleOf : undefined;
  if (mult) {
    const a = Math.ceil(lo / mult);
    const b = Math.floor(hi / mult);
    return Number(((a + Math.floor(roll(at.seed, 'num') * (b - a + 1))) * mult).toPrecision(12));
  }
  if (integer) {
    lo = Math.ceil(lo);
    return lo + Math.floor(roll(at.seed, 'num') * (Math.floor(hi) - lo + 1));
  }
  return Number((lo + roll(at.seed, 'num') * (hi - lo)).toFixed(s['x-decimals'] || 2));
}

/** Change the variable part of an ID, keeping its style: ORD-1042 -> ORD-7318. */
export function morphId(example: string, seed: number): string {
  if (!/\d/.test(example)) return example;
  const cut = Math.max(example.lastIndexOf('-'), example.lastIndexOf('_')) + 1;
  const tail = [...example.slice(cut)].map((c, i) => {
    const r = roll(seed, 'morph', i);
    if (/\d/.test(c)) return String(i === 0 && c !== '0' ? 1 + Math.floor(r * 9) : Math.floor(r * 10));
    if (/[a-f]/.test(c)) return 'abcdef'[Math.floor(r * 6)];
    if (/[A-F]/.test(c)) return 'ABCDEF'[Math.floor(r * 6)];
    return c;
  });
  return example.slice(0, cut) + tail.join('');
}

function genDate(s: Schema, at: At, dateOnly: boolean): string {
  const seen = ((s.examples ?? []) as unknown[]).map((x) => Date.parse(String(x))).filter(Number.isFinite);
  const lo = seen.length ? Math.min(...seen) : EPOCH - 90 * DAY;
  const hi = seen.length ? Math.max(...seen) : EPOCH;
  const iso = new Date(lo + Math.floor(roll(at.seed, 'date') * (hi - lo + 1))).toISOString();
  return dateOnly ? iso.slice(0, 10) : iso;
}

function genString(s: Schema, ctx: Ctx, at: At): string {
  const { faker } = ctx;
  faker.seed(at.seed);
  const learned: string[] = Array.isArray(s.examples) ? s.examples.filter((x: unknown) => typeof x === 'string') : [];
  const fit = (v: string): string => {
    if (s.minLength && v.length < s.minLength) v = v.padEnd(s.minLength, v || 'x');
    return s.maxLength !== undefined ? v.slice(0, s.maxLength) : v;
  };

  switch (s.format) {
    case 'uuid': return faker.string.uuid();
    case 'date-time': return genDate(s, at, false);
    case 'date': return genDate(s, at, true);
    case 'time': return genDate(s, at, false).slice(11, 19);
    case 'email': return faker.internet.exampleEmail().toLowerCase();
    case 'ipv4': return faker.internet.ipv4();
    case 'ipv6': return faker.internet.ipv6();
    case 'hostname': return `${faker.lorem.word()}.example.com`;
    case 'byte': return Buffer.from(faker.lorem.words(3)).toString('base64');
    case 'uri':
    case 'url': if (!learned.length) return s.example ?? `https://example.com/${faker.lorem.slug(2)}`;
  }
  if (isIdName(at.name)) {
    const example = learned.length ? pickFrom(learned, at.seed) : s.example;
    // Foreign keys keep values that were really seen; an entity's own ID must vary.
    if (example) return ID_KEYS.includes(at.name) ? morphId(String(example), at.seed) : String(example);
    if (!s.pattern) return fit(faker.string.alphanumeric({ length: 10, casing: 'lower' }));
  }
  if (learned.length) return pickFrom(learned, at.seed);
  if (s.pattern) {
    try {
      const v = faker.helpers.fromRegExp(
        // Faker lacks these character classes
        String(s.pattern).replace(/^\^|\$$/g, '').replaceAll('\\d', '[0-9]').replaceAll('\\w', '[A-Za-z0-9]'),
      );
      if (new RegExp(s.pattern).test(v)) return v;
    } catch { /* unsupported pattern: use the fallbacks below */ }
  }
  return fit(byName(at.name, at.parent, faker) ?? s.example ?? faker.lorem.words({ min: 2, max: 4 }));
}

function byName(name: string, parent: string, f: Faker): string | undefined {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  const table: [RegExp, () => string][] = [
    [/email$/, () => f.internet.exampleEmail().toLowerCase()],
    [/^(first|given)name$/, () => f.person.firstName()],
    [/^(last|family|sur)name$/, () => f.person.lastName()],
    [/^(username|login|handle)$/, () => f.internet.username()],
    [/^(fullname|displayname)$|(user|customer|person|author|owner|contact|employee)name$/, () => f.person.fullName()],
    [/company|organi[sz]ation|vendor|supplier/, () => f.company.name()],
    [/^name$/, () => (PERSON.test(parent) ? f.person.fullName() : f.commerce.productName())],
    [/productname|^product$/, () => f.commerce.productName()],
    [/phone|mobile/, () => f.helpers.replaceSymbols('+155555501##')],
    [/^city$/, () => f.location.city()],
    [/countrycode$/, () => f.location.countryCode()],
    [/^country$/, () => f.location.country()],
    [/^(state|province|region)$/, () => f.location.state()],
    [/zip|postal|postcode/, () => f.location.zipCode()],
    [/street|address(line)?1?$/, () => f.location.streetAddress()],
    [/avatar|image|photo|thumbnail/, () => `https://picsum.photos/seed/${f.string.alphanumeric(8)}/400/300`],
    [/url$|link$|website/, () => `https://example.com/${f.lorem.slug(2)}`],
    [/currency/, () => f.finance.currencyCode()],
    [/colou?r$/, () => f.color.human()],
    [/slug$/, () => f.lorem.slug(3)],
    [/(at|date|timestamp)$/, () => (/(created|updated|deleted|modified|start|end|due|issued|paid|shipped|ordered|expires?)(at|date)$|^date$|timestamp$/.test(n)
      ? new Date(EPOCH - Math.floor(f.number.float() * 90 * DAY)).toISOString() : f.lorem.word())],
    [/title|subject|headline/, () => f.lorem.sentence({ min: 3, max: 6 }).replace(/\.$/, '')],
    [/description|summary|body|content|comment|notes?$|message|bio/, () => f.lorem.sentences({ min: 1, max: 2 })],
    [/^sku$/, () => f.string.alphanumeric({ length: 8, casing: 'upper' })],
  ];
  return table.find(([re]) => re.test(n))?.[1]();
}

/** For writes, reflect the client's own fields in the response where the shape has them. */
export function echo(schema: Schema, response: Json, sent: Json, doc?: unknown): Json {
  const s = resolveSchema(schema, doc)?.schema;
  if (!s || !isObject(response) || !isObject(sent)) return response;
  const props: Record<string, Schema> = s.properties ?? {};
  const out: JsonObject = { ...(response as JsonObject) };
  let matched = false;
  for (const [k, v] of Object.entries(sent)) {
    if (!Object.hasOwn(props, k) || props[k]?.writeOnly || v === undefined) continue;
    const field = resolveSchema(props[k]!, doc)?.schema;
    if (!field || field.writeOnly) continue;
    const t = typeOf(field);
    const actual = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (t && actual !== (t === 'integer' ? 'number' : t) && v !== null) continue;
    matched = true;
    // Merge objects so server-side fields the client did not send are kept.
    if (Array.isArray(v)) {
      out[k] = echoArray(field, v, doc);
      continue;
    }
    out[k] = isObject(v) ? echo(props[k]!, isObject(out[k]) ? out[k]! : {}, v as Json, doc) : (v as Json);
  }
  if (!matched) {
    for (const wrapper of ['data', 'result', 'item']) {
      if (isObject(out[wrapper]) && Object.hasOwn(props, wrapper)) out[wrapper] = echo(props[wrapper]!, out[wrapper]!, sent, doc);
    }
  }
  return out;
}

function echoArray(schema: Schema, values: Json[], doc: unknown): Json[] {
  const item = schema.items && resolveSchema(schema.items, doc)?.schema;
  if (!item || item.writeOnly) return [];
  return values.map((v) => Array.isArray(v) ? echoArray(item, v, doc) : isObject(v) ? echo(item, {}, v, doc) : v);
}
