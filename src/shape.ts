import { looksLikeId } from './paths.ts';
import { isObject, type Json } from './util.ts';

/** What has been observed at one position in a JSON document, across all samples. */
export interface Shape {
  n: number;
  null?: number;
  boolean?: { n: number; yes: number };
  number?: { n: number; min: number; max: number; decimals: number };
  string?: { n: number; format?: string; examples: string[] };
  array?: { n: number; min: number; max: number; items: Shape };
  object?: { n: number; props: Record<string, Shape>; map?: { keys: string[]; values: Shape } };
}

export type Schema = Record<string, any>;

const MAX_EXAMPLES = 20;
const FORMATS: [string, RegExp][] = [
  ['uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i],
  ['date-time', /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/],
  ['date', /^\d{4}-\d\d-\d\d$/],
  ['email', /^[^\s@]+@[^\s@]+\.[^\s@]+$/],
  ['uri', /^https?:\/\/\S+$/],
];

export const emptyShape = (): Shape => ({ n: 0 });

const addExample = (list: string[], s: string) => {
  if (list.length < MAX_EXAMPLES && !list.includes(s)) list.push(s);
};

export function observe(shape: Shape, v: Json): void {
  shape.n++;
  if (v === null) shape.null = (shape.null ?? 0) + 1;
  else if (typeof v === 'boolean') {
    const s = (shape.boolean ??= { n: 0, yes: 0 });
    s.n++;
    if (v) s.yes++;
  } else if (typeof v === 'number') {
    const s = (shape.number ??= { n: 0, min: v, max: v, decimals: 0 });
    s.n++;
    s.min = Math.min(s.min, v);
    s.max = Math.max(s.max, v);
    s.decimals = Math.max(s.decimals, Math.min(6, /\.(\d+)$/.exec(String(v))?.[1]!.length ?? 0));
  } else if (typeof v === 'string') {
    const format = FORMATS.find(([, re]) => re.test(v))?.[0];
    const s = (shape.string ??= { n: 0, format, examples: [] });
    s.n++;
    if (s.format !== format) delete s.format;
    addExample(s.examples, v.slice(0, 200));
  } else if (Array.isArray(v)) {
    const s = (shape.array ??= { n: 0, min: v.length, max: v.length, items: emptyShape() });
    s.n++;
    s.min = Math.min(s.min, v.length);
    s.max = Math.max(s.max, v.length);
    for (const item of v) observe(s.items, item);
  } else {
    const s = (shape.object ??= { n: 0, props: {} });
    s.n++;
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__') continue;
      if (looksLikeId(k)) {
        // An object keyed by ID is a dictionary, not a growing set of fields.
        s.map ??= { keys: [], values: emptyShape() };
        addExample(s.map.keys, k);
        observe(s.map.values, x);
      } else {
        if (!Object.hasOwn(s.props, k)) s.props[k] = emptyShape();
        observe(s.props[k]!, x);
      }
    }
  }
}

/** Convert to JSON Schema. The x- fields carry observed frequencies for the generator. */
export function toSchema(shape: Shape): Schema {
  const kinds = (['object', 'array', 'string', 'number', 'boolean'] as const)
    .filter((k) => shape[k])
    .sort((a, b) => shape[b]!.n - shape[a]!.n);
  const out: Schema = {};
  if (shape.null) out['x-null'] = shape.null / shape.n;
  switch (kinds[0]) {
    case 'boolean':
      return { ...out, type: 'boolean', 'x-true': shape.boolean!.yes / shape.boolean!.n };
    case 'number': {
      const { min, max, decimals } = shape.number!;
      return { ...out, type: decimals ? 'number' : 'integer', minimum: min, maximum: max, 'x-decimals': decimals };
    }
    case 'string': {
      const { format, examples } = shape.string!;
      return { ...out, type: 'string', ...(format && { format }), examples };
    }
    case 'array': {
      const { min, max, items } = shape.array!;
      return { ...out, type: 'array', minItems: min, maxItems: items.n ? max : 0, items: toSchema(items) };
    }
    case 'object': {
      const { n, props, map } = shape.object!;
      return {
        ...out,
        type: 'object',
        required: Object.keys(props).filter((k) => props[k]!.n === n),
        properties: Object.fromEntries(
          Object.entries(props).map(([k, p]) => [k, { ...toSchema(p), 'x-presence': p.n / n }]),
        ),
        ...(map && { additionalProperties: toSchema(map.values), 'x-keys': map.keys }),
      };
    }
    default:
      return shape.null ? { type: 'null' } : {};
  }
}

const ID_FIELD = /(id|uuid|key|slug|code|number|ref|name|date)$/i;

/** Where a path parameter's value reappears in the body, e.g. "data.id" or "*.orderId". */
export function findLinks(body: Json, value: string, path = '', depth = 0): string[] {
  if (depth > 5) return [];
  const at = (k: string) => (path ? `${path}.${k}` : k);
  if (Array.isArray(body)) {
    const all = body.slice(0, 20).map((x) => findLinks(x, value, at('*'), depth + 1));
    return all.length ? all.reduce((a, b) => a.filter((x) => b.includes(x))) : [];
  }
  if (!isObject(body)) return [];
  return Object.entries(body).flatMap(([k, x]) =>
    typeof x === 'object' ? findLinks(x, value, at(k), depth + 1)
      : ID_FIELD.test(k) && String(x) === value ? [at(k)] : []);
}

const mergeLists = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])].slice(0, MAX_EXAMPLES);

/** What one observer would have learned from the samples of both. Neither is changed. */
export function mergeShapes(a: Shape, b: Shape): Shape {
  if (!a.n || !b.n) return structuredClone(a.n ? a : b);
  const out: Shape = { n: a.n + b.n };
  const both = <T>(x: T | undefined, y: T | undefined, merge: (x: T, y: T) => T): T | undefined =>
    x !== undefined && y !== undefined ? merge(x, y) : structuredClone(x ?? y);
  if (a.null || b.null) out.null = (a.null ?? 0) + (b.null ?? 0);
  out.boolean = both(a.boolean, b.boolean, (x, y) => ({ n: x.n + y.n, yes: x.yes + y.yes }));
  out.number = both(a.number, b.number, (x, y) => ({ n: x.n + y.n, min: Math.min(x.min, y.min), max: Math.max(x.max, y.max), decimals: Math.max(x.decimals, y.decimals) }));
  out.string = both(a.string, b.string, (x, y) => ({ n: x.n + y.n, ...(x.format && x.format === y.format && { format: x.format }), examples: mergeLists(x.examples, y.examples) }));
  out.array = both(a.array, b.array, (x, y) => ({ n: x.n + y.n, min: Math.min(x.min, y.min), max: Math.max(x.max, y.max), items: mergeShapes(x.items, y.items) }));
  out.object = both(a.object, b.object, (x, y) => {
    const props: Record<string, Shape> = {};
    for (const k of new Set([...Object.keys(x.props), ...Object.keys(y.props)])) {
      props[k] = mergeShapes(Object.hasOwn(x.props, k) ? x.props[k]! : emptyShape(), Object.hasOwn(y.props, k) ? y.props[k]! : emptyShape());
    }
    const map = x.map && y.map ? { keys: mergeLists(x.map.keys, y.map.keys), values: mergeShapes(x.map.values, y.map.values) } : structuredClone(x.map ?? y.map);
    return { n: x.n + y.n, props, ...(map && { map }) };
  });
  // Absent kinds stay absent, so that a merged shape looks like an observed one.
  for (const k of Object.keys(out) as (keyof Shape)[]) if (out[k] === undefined) delete out[k];
  return out;
}
