import { resolveSchema, typeOf } from './generate.ts';
import { looksLikeId } from './paths.ts';
import type { Schema, Shape } from './shape.ts';
import { isObject, type Json } from './util.ts';

export interface Difference {
  /** Where in the body, e.g. "items[].price". */
  path: string;
  kind: 'missing' | 'type' | 'null' | 'new';
  message: string;
}

/** Fewer samples than this say little about what is always there. */
const ENOUGH = 5;
const MAX_ITEMS = 20;

const kindOf = (v: Json) => (v === null ? 'null' : Array.isArray(v) ? 'array' : (typeof v as 'object' | 'string' | 'number' | 'boolean'));
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);
const name = (path: string) => path || 'the body';

const unique = (all: Difference[]) => [...new Map(all.map((d) => [`${d.kind} ${d.path}`, d])).values()];

/** How a response differs from every earlier one. Values are never part of the message. */
export function compareToShape(shape: Shape, value: Json, path = ''): Difference[] {
  if (shape.n < ENOUGH) return [];
  const known = (['object', 'array', 'string', 'number', 'boolean'] as const).filter((k) => shape[k]);
  if (!known.length) return [];
  const kind = kindOf(value);
  if (kind === 'null') {
    return shape.null ? [] : [{ path, kind: 'null', message: `${name(path)} is null, and never was before` }];
  }
  if (!shape[kind]) {
    return [{ path, kind: 'type', message: `${name(path)} is now ${kind}, and was ${known.join(' or ')}` }];
  }
  if (Array.isArray(value)) {
    return unique(value.slice(0, MAX_ITEMS).flatMap((x) => compareToShape(shape.array!.items, x, `${path}[]`)));
  }
  if (!isObject(value)) return [];
  const { n, props } = shape.object!;
  const out: Difference[] = [];
  for (const [k, p] of Object.entries(props)) {
    if (Object.hasOwn(value, k)) out.push(...compareToShape(p, value[k]!, join(path, k)));
    else if (p.n === n && n >= ENOUGH) out.push({ path: join(path, k), kind: 'missing', message: `${join(path, k)} is gone, and was always there before` });
  }
  for (const k of Object.keys(value)) {
    if (!Object.hasOwn(props, k) && !looksLikeId(k) && k !== '__proto__') {
      out.push({ path: join(path, k), kind: 'new', message: `${join(path, k)} is new` });
    }
  }
  return out;
}

/** How a response breaks its OpenAPI schema. Only structure is checked, not formats or limits. */
export function compareToSchema(raw: Schema, value: Json, doc: unknown, path = '', depth = 0): Difference[] {
  if (depth > 12) return [];
  const options: unknown = raw?.oneOf ?? raw?.anyOf;
  if (Array.isArray(options) && options.length) {
    const results = options.map((o) => compareToSchema(o, value, doc, path, depth + 1));
    return results.reduce((a, b) => (b.length < a.length ? b : a));
  }
  const s = resolveSchema(raw, doc)?.schema;
  if (!s) return [];
  if (s !== raw && (s.oneOf || s.anyOf)) return compareToSchema(s, value, doc, path, depth + 1);
  const types: string[] = Array.isArray(s.type) ? s.type : typeOf(s) ? [typeOf(s)!] : [];
  const kind = kindOf(value);
  if (kind === 'null') {
    const fine = !types.length || types.includes('null') || s.nullable === true || s.enum?.includes(null);
    return fine ? [] : [{ path, kind: 'null', message: `${name(path)} is null, which the spec does not allow` }];
  }
  if (types.length && !types.includes(kind) && !(kind === 'number' && (types.includes('integer') && Number.isInteger(value)))) {
    return [{ path, kind: 'type', message: `${name(path)} is ${kind}, and the spec says ${types.join(' or ')}` }];
  }
  if (Array.isArray(value)) {
    return s.items ? unique(value.slice(0, MAX_ITEMS).flatMap((x) => compareToSchema(s.items, x, doc, `${path}[]`, depth + 1))) : [];
  }
  if (!isObject(value)) return [];
  const props: Record<string, Schema> = s.properties ?? {};
  const out: Difference[] = [];
  for (const k of (s.required ?? []) as string[]) {
    if (!Object.hasOwn(value, k) && !props[k]?.writeOnly) {
      out.push({ path: join(path, k), kind: 'missing', message: `${join(path, k)} is missing, and the spec requires it` });
    }
  }
  for (const [k, p] of Object.entries(props)) {
    if (Object.hasOwn(value, k)) out.push(...compareToSchema(p, value[k]!, doc, join(path, k), depth + 1));
  }
  return out;
}

/** Fields that a service really leaves out or sets to null at times, such as "items.*.note". */
export function optionalFields(shape: Shape, path = '', depth = 0): string[] {
  if (depth > 6) return [];
  if (shape.array) return optionalFields(shape.array.items, join(path, '*'), depth + 1);
  if (!shape.object) return [];
  const { n, props } = shape.object;
  return Object.entries(props).flatMap(([k, p]) => {
    if (!/^[\w$-]+$/.test(k)) return [];
    return p.n < n || p.null ? [join(path, k)] : optionalFields(p, join(path, k), depth + 1);
  });
}

/** The same from a spec: fields that may be null, or that a list of required fields leaves out. */
export function optionalInSchema(raw: Schema, doc: unknown, path = '', depth = 0): string[] {
  const s = depth > 6 ? undefined : resolveSchema(raw, doc)?.schema;
  if (!s) return [];
  if (typeOf(s) === 'array') return s.items ? optionalInSchema(s.items, doc, join(path, '*'), depth + 1) : [];
  return Object.entries<Schema>(s.properties ?? {}).flatMap(([k, p]) => {
    if (!/^[\w$-]+$/.test(k) || p?.writeOnly) return [];
    const nullable = p?.nullable === true || (Array.isArray(p?.type) && p.type.includes('null'));
    const optional = nullable || (Array.isArray(s.required) && !s.required.includes(k));
    return optional ? [join(path, k)] : optionalInSchema(p, doc, join(path, k), depth + 1);
  });
}
