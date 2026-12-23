import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { ConfigError } from './config.ts';
import { matchTemplate } from './paths.ts';
import type { Schema } from './shape.ts';
import { isObject, type Json } from './util.ts';

export interface OperationMatch {
  template: string;
  params: Record<string, string>;
  status: number;
  schema?: Schema;
  example?: Json;
  doc: unknown;
}

/** Mock definitions from an OpenAPI 3.x or Swagger 2.0 file. */
export class OpenApi {
  readonly operations: number;
  private doc: Record<string, any>;
  private byMethod = new Map<string, Map<string, any>>();
  private bases: string[];

  constructor(file: string) {
    let doc: unknown;
    try {
      doc = parse(readFileSync(file, 'utf8'), { maxAliasCount: 1000 });
    } catch (e) {
      throw new ConfigError(`cannot load OpenAPI file ${file}: ${(e as Error).message}`);
    }
    if (!isObject(doc) || !isObject(doc.paths)) throw new ConfigError(`${file} is not an OpenAPI document (no "paths")`);
    this.doc = doc;
    let count = 0;
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        if (!isObject(item?.[method])) continue;
        const key = method.toUpperCase();
        if (!this.byMethod.has(key)) this.byMethod.set(key, new Map());
        this.byMethod.get(key)!.set(path, item[method]);
        count++;
      }
    }
    this.operations = count;
    const servers: string[] = Array.isArray(doc.servers) ? doc.servers.map((s: any) => String(s?.url ?? '')) : [];
    const paths = servers.map((u) => (URL.canParse(u, 'http://x') ? new URL(u, 'http://x').pathname : ''));
    if (typeof doc.basePath === 'string') paths.push(doc.basePath);
    this.bases = [...new Set(['', ...paths.map((p) => p.replace(/\/+$/, ''))])];
  }

  match(method: string, path: string): OperationMatch | undefined {
    const ops = this.byMethod.get(method);
    if (!ops) return undefined;
    for (const base of this.bases) {
      if (base && !path.startsWith(`${base}/`)) continue;
      const m = matchTemplate(path.slice(base.length), ops.keys());
      if (m) return { ...m, ...this.response(ops.get(m.template)), doc: this.doc };
    }
    return undefined;
  }

  private response(op: any): { status: number; schema?: Schema; example?: Json } {
    const responses: Record<string, any> = isObject(op.responses) ? op.responses : {};
    const code = Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).sort()[0]
      ?? Object.keys(responses).find((c) => /^2xx$/i.test(c))
      ?? (Object.hasOwn(responses, 'default') ? 'default' : undefined);
    const status = Number(code) || 200;
    if (!code) return { status };
    let r = responses[code];
    if (typeof r?.$ref === 'string') {
      r = r.$ref.replace(/^#\//, '').split('/').reduce((cur: any, k: string) => cur?.[k], this.doc);
    }
    if (r?.schema) return { status, schema: r.schema, example: r.examples?.['application/json'] }; // Swagger 2.0
    const media = Object.entries<any>(r?.content ?? {}).find(([t]) => /[/+]json|^\*\/\*/i.test(t))?.[1];
    const named = Object.values<any>(media?.examples ?? {})[0]?.value;
    return { status, schema: media?.schema, example: media?.example ?? named };
  }
}
