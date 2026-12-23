import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compareToShape, optionalFields, type Difference } from './drift.ts';
import { writeAtomic } from './journal.ts';
import { inferTemplate, matchTemplate } from './paths.ts';
import { emptyShape, findLinks, observe, toSchema, type Schema, type Shape } from './shape.ts';
import { sha256, type Json } from './util.ts';

export interface Recording {
  recordedAt: string;
  method: string;
  path: string;
  query: string;
  status: number;
  headers: Record<string, string>;
  /** Absent when the response had no body. */
  body?: Json;
}

export interface Endpoint {
  method: string;
  template: string;
  statuses: Record<string, number>;
  shape: Shape;
  /** For each path parameter, the body paths that repeat its value. */
  links: Record<string, string[]>;
}

export interface LearnedMatch {
  template: string;
  params: Record<string, string>;
  status: number;
  schema?: Schema;
  links: Record<string, string>;
}

const MAX_ENDPOINTS = 2000;

/** Recordings and learned shapes for one service, kept as readable JSON files. */
export class Store {
  private dir: string;
  private shapesFile: string;
  private files = new Map<string, string>(); // key -> file name, oldest first
  private lastContent = new Map<string, string>();
  private endpoints = new Map<string, Endpoint>();
  private hints: string[];
  private max: number;
  private timer?: NodeJS.Timeout;

  constructor(dataDir: string, service: string, hints: string[], maxRecordings: number) {
    this.dir = join(dataDir, service, 'recordings');
    this.shapesFile = join(dataDir, service, 'shapes.json');
    this.hints = hints;
    this.max = maxRecordings;
    mkdirSync(this.dir, { recursive: true });
    readdirSync(this.dir)
      .flatMap((f) => {
        const key = /_([0-9a-f]{24})\.json$/.exec(f)?.[1];
        return key ? [{ f, key, t: statSync(join(this.dir, f)).mtimeMs }] : [];
      })
      .sort((a, b) => a.t - b.t)
      .forEach(({ f, key }) => this.files.set(key, f));
    let text: string | undefined;
    try {
      text = readFileSync(this.shapesFile, 'utf8');
    } catch { /* nothing learned yet */ }
    if (text) {
      try {
        for (const e of JSON.parse(text) as Endpoint[]) this.endpoints.set(`${e.method} ${e.template}`, e);
      } catch {
        throw new Error(`${this.shapesFile} is damaged; fix or delete it`);
      }
    }
  }

  get counts() {
    return { recordings: this.files.size, endpoints: this.endpoints.size };
  }

  has(key: string): boolean {
    return this.files.has(key);
  }

  find(key: string): Recording | undefined {
    const file = this.files.get(key);
    if (!file) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.dir, file), 'utf8'));
    } catch {
      this.files.delete(key); // removed or damaged on disk
      this.lastContent.delete(key);
      return undefined;
    }
  }

  /** Returns false if this is what was already stored. */
  save(key: string, rec: Recording): boolean {
    const content = sha256(JSON.stringify([rec.status, rec.headers, rec.body ?? null]));
    if (this.files.has(key) && this.lastContent.get(key) === content) return false;
    const slug = rec.path.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root';
    const file = `${rec.method}_${slug}_${key}.json`;
    writeAtomic(join(this.dir, file), rec);
    this.files.delete(key);
    this.files.set(key, file);
    this.lastContent.set(key, content);
    while (this.files.size > this.max) {
      const [oldKey, oldFile] = this.files.entries().next().value!;
      rmSync(join(this.dir, oldFile), { force: true });
      this.files.delete(oldKey);
      this.lastContent.delete(oldKey);
    }
    return true;
  }

  /** Returns how the response differs from everything seen on this endpoint before. */
  learn(method: string, path: string, status: number, body: Json | undefined): Difference[] {
    const { template, params } = inferTemplate(path, this.hints);
    const id = `${method} ${template}`;
    let e = this.endpoints.get(id);
    if (!e) {
      if (this.endpoints.size >= MAX_ENDPOINTS) return [];
      e = { method, template, statuses: {}, shape: emptyShape(), links: {} };
      this.endpoints.set(id, e);
    }
    e.statuses[status] = (e.statuses[status] ?? 0) + 1;
    const differences = body === undefined ? [] : compareToShape(e.shape, body);
    if (body !== undefined) {
      observe(e.shape, body);
      for (const [name, value] of Object.entries(params)) {
        const found = findLinks(body, value);
        const known = e.links[name];
        e.links[name] = known ? known.filter((p) => found.includes(p)) : found;
      }
    }
    this.changed();
    return differences;
  }

  private changed(): void {
    this.timer ??= setTimeout(() => this.flush(), 1000).unref();
  }

  templateOf(path: string): string {
    return inferTemplate(path, this.hints).template;
  }

  optional(method: string, path: string): string[] {
    const e = this.endpoints.get(`${method} ${this.templateOf(path)}`);
    return e ? optionalFields(e.shape) : [];
  }

  listEndpoints(): Endpoint[] {
    return [...this.endpoints.values()];
  }

  *recordings(): Generator<{ key: string; recording: Recording }> {
    for (const key of [...this.files.keys()]) {
      const recording = this.find(key);
      if (recording) yield { key, recording };
    }
  }

  /** Take over what another Understub learned, if it has seen more. */
  adopt(e: Endpoint): boolean {
    const id = `${e.method} ${e.template}`;
    if ((this.endpoints.get(id)?.shape.n ?? -1) >= e.shape.n || this.endpoints.size >= MAX_ENDPOINTS) return false;
    this.endpoints.set(id, e);
    this.changed();
    return true;
  }

  learned(method: string, path: string): LearnedMatch | undefined {
    const templates = [...this.endpoints.values()].filter((e) => e.method === method).map((e) => e.template);
    // Infer first: /orders/export must not be answered with the shape of /orders/{orderId}.
    const m = matchTemplate(path, templates.filter((t) => t === inferTemplate(path, this.hints).template));
    if (!m) return undefined;
    const e = this.endpoints.get(`${method} ${m.template}`)!;
    const status = Number(Object.entries(e.statuses).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 200);
    const links: Record<string, string> = {};
    for (const [name, value] of Object.entries(m.params)) {
      for (const p of e.links[name] ?? []) links[p] = value;
    }
    return { ...m, status, links, schema: e.shape.n ? toSchema(e.shape) : undefined };
  }

  flush(): void {
    clearTimeout(this.timer);
    if (!this.timer) return;
    this.timer = undefined;
    try {
      writeAtomic(this.shapesFile, [...this.endpoints.values()]);
    } catch (e) {
      console.error(`understub: could not save ${this.shapesFile}: ${(e as Error).message}`);
    }
  }
}
