import { ID_KEYS, morphId } from './generate.ts';
import { isJsonObject, seedOf, sha256, type Json, type JsonObject } from './util.ts';

const WRAPPERS = ['data', 'result', 'item'];
const LISTS = ['data', 'items', 'results', 'records', 'content', 'rows', 'list'];
const TOTALS = ['total', 'totalCount', 'total_count', 'totalItems', 'totalElements', 'count'];
const PAGE = /^(page|page_?number|offset|skip|cursor|after)$/i;
const LIMIT = /^(limit|per_?page|page_?size|size|take|first)$/i;
const MAX_ENTRIES = 1000;

export interface Entry {
  /** Null once deleted. */
  value: JsonObject | null;
  created: boolean;
}

const idKeyOf = (v: JsonObject) => ID_KEYS.find((k) => typeof v[k] === 'string' || typeof v[k] === 'number');

/** The object a response is about, and how to put a changed one back. */
function entityOf(body: Json | undefined): { value: JsonObject; replace: (v: JsonObject) => Json } | undefined {
  if (!isJsonObject(body)) return undefined;
  if (!idKeyOf(body)) {
    const w = WRAPPERS.find((k) => isJsonObject(body[k]));
    if (w) return { value: body[w] as JsonObject, replace: (v) => ({ ...body, [w]: v }) };
  }
  return { value: body, replace: (v) => v };
}

function listOf(body: Json, path: string): { items: Json[]; replace: (items: Json[], delta: number) => Json } | undefined {
  if (Array.isArray(body)) return { items: body, replace: (items) => items };
  if (!isJsonObject(body)) return undefined;
  const key = [path.split('/').filter(Boolean).at(-1) ?? '', ...LISTS].find((k) => Object.hasOwn(body, k) && Array.isArray(body[k]));
  if (!key) return undefined;
  return {
    items: body[key] as Json[],
    replace: (items, delta) => {
      const out: JsonObject = { ...body, [key]: items };
      for (const t of TOTALS) if (typeof out[t] === 'number') out[t] = Math.max(0, (out[t] as number) + delta);
      return out;
    },
  };
}

const childPath = (collection: string, id: Json) => `${collection.replace(/\/+$/, '')}/${encodeURIComponent(String(id))}`;

/** A different ID in the same style, for a second item that would otherwise repeat the first. */
function anotherId(id: string | number, n: number): string | number {
  if (typeof id === 'number') return id + n;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    const h = sha256(id, String(n));
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  const next = morphId(id, seedOf(id, n));
  return next === id ? `${id}-${n}` : next;
}

/** Changes made while a service is mocked, so that later reads show them. Never written to a file. */
export class Memory {
  private entries = new Map<string, Entry>();

  get size(): number {
    return this.entries.size;
  }

  /** Set when a database is shared with other instances. */
  onSet?: (key: string) => void;
  onClear?: () => void;

  clear(): void {
    if (this.entries.size) this.onClear?.();
    this.entries.clear();
  }

  /** The same, after another instance did. */
  forget(): void {
    this.entries.clear();
  }

  entry(key: string): Entry | undefined {
    return this.entries.get(key);
  }

  private set(scope: string, path: string, entry: Entry): void {
    const key = `${scope} ${path}`;
    this.receive(key, entry);
    this.onSet?.(key);
  }

  receive(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  private get(scope: string, path: string): Entry | undefined {
    return this.entries.get(`${scope} ${path.replace(/(.)\/+$/, '$1')}`);
  }

  /** Remember a mocked write, and return the body to answer with. `current` reads the item as it is now. */
  write(scope: string, method: string, path: string, sent: Json | undefined, body: Json | undefined, current: () => Json | undefined): Json | undefined {
    path = path.replace(/(.)\/+$/, '$1');
    if (method === 'DELETE') {
      this.set(scope, path, { value: null, created: false });
      return body;
    }
    const answer = entityOf(body);
    if (method === 'POST') {
      const idKey = answer && idKeyOf(answer.value);
      if (!answer || !idKey) return body;
      const first = answer.value[idKey] as string | number;
      let id = first;
      for (let n = 1; this.get(scope, childPath(path, id)); n++) id = anotherId(first, n);
      const value = { ...answer.value, [idKey]: id };
      this.set(scope, childPath(path, id), { value, created: true });
      return answer.replace(value);
    }
    if (!isJsonObject(sent)) return body;
    const before = this.get(scope, path);
    const base = before?.value ?? entityOf(current())?.value ?? {};
    const idKey = idKeyOf(base);
    const value: JsonObject = { ...base, ...(sent as JsonObject), ...(idKey && { [idKey]: base[idKey]! }) };
    this.set(scope, path, { value, created: before?.created ?? false });
    if (!answer) return body;
    const shown = Object.keys(answer.value).filter((k) => Object.hasOwn(value, k));
    return answer.replace({ ...answer.value, ...Object.fromEntries(shown.map((k) => [k, value[k]!])) });
  }

  /** Apply remembered changes to a read. Null means the item was deleted; `changed` says if anything applied. */
  read(scope: string, path: string, search: string, body: Json | undefined): { body: Json | undefined | null; changed: boolean } {
    if (!this.entries.size) return { body, changed: false };
    path = path.replace(/(.)\/+$/, '$1');
    const own = this.get(scope, path);
    if (own) {
      if (!own.value) return { body: null, changed: true };
      const base = entityOf(body);
      return { body: base ? base.replace({ ...base.value, ...own.value }) : own.value, changed: true };
    }
    const list = body === undefined ? undefined : listOf(body, path);
    if (!list) return { body, changed: false };

    let changed = false;
    let delta = 0;
    const present = new Set<string>();
    const items = list.items.flatMap((item) => {
      const idKey = isJsonObject(item) ? idKeyOf(item) : undefined;
      if (!idKey) return [item];
      const at = childPath(path, (item as JsonObject)[idKey]!);
      const e = this.get(scope, at);
      if (!e) return [item];
      present.add(`${scope} ${at}`);
      changed = true;
      if (!e.value) {
        delta--;
        return [];
      }
      const keys = Object.keys(item as object).filter((k) => Object.hasOwn(e.value!, k));
      return [{ ...(item as JsonObject), ...Object.fromEntries(keys.map((k) => [k, e.value![k]!])) }];
    });

    const query = [...new URLSearchParams(search)];
    const laterPage = query.some(([k, v]) => PAGE.test(k) && !['', '0', '1'].includes(v));
    const added: Json[] = [];
    if (!laterPage) {
      const prefix = `${scope} ${path}/`;
      for (const [key, e] of this.entries) {
        if (!e.created || !e.value || present.has(key) || !key.startsWith(prefix) || key.slice(prefix.length).includes('/')) continue;
        // Filters that name a field must match, or the item would show up where it does not belong.
        if (query.some(([k, v]) => Object.hasOwn(e.value!, k) && String(e.value![k]) !== v)) continue;
        added.unshift(e.value);
      }
    }
    if (!changed && !added.length) return { body, changed: false };
    const limit = Number(query.find(([k]) => LIMIT.test(k))?.[1] ?? Infinity);
    const all = [...added, ...items];
    return { body: list.replace(limit > 0 ? all.slice(0, limit) : all, delta + added.length), changed: true };
  }
}
