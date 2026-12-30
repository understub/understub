import { existsSync, lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, type Config } from './config.ts';
import { writeAtomic } from './journal.ts';
import { isObject } from './util.ts';

const kinds = ['recording', 'endpoint', 'memory', 'change', 'outage'] as const;
type Counts = Record<typeof kinds[number], number>;

/** Offline only: running replicas could otherwise write their old working copies back. */
export async function purge(config: Config, service: string, apply = false): Promise<Counts> {
  if (!config.services.some((s) => s.name === service)) throw new ConfigError('purge requires one configured service name');
  const counts: Counts = { recording: 0, endpoint: 0, memory: 0, change: 0, outage: 0 };
  if (config.database) {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: config.database, connectionTimeoutMillis: 3000 });
    try {
      await client.connect();
      const query = apply
        ? 'delete from understub_items where service = $1 and kind = any($2) returning kind'
        : 'select kind from understub_items where service = $1 and kind = any($2)';
      const result = await client.query<{ kind: keyof Counts; n: number }>(
        `with items as (${query}) select kind, count(*)::int as n from items group by kind`, [service, kinds]);
      for (const row of result.rows) counts[row.kind] = row.n;
    } finally {
      await client.end();
    }
    return counts;
  }

  const dir = join(config.dataDir, service);
  const recordings = join(dir, 'recordings');
  const shapes = join(dir, 'shapes.json');
  for (const path of [dir, recordings, shapes]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing symbolic link: ${path}`);
  }
  const files = existsSync(recordings) ? readdirSync(recordings, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(GET|POST|PUT|PATCH|DELETE)_[\w-]+_[a-f0-9]{24}\.json$/.test(f.name)) : [];
  counts.recording = files.length;
  const readList = (file: string): unknown[] => {
    const list: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(list)) throw new Error(`invalid list in ${file}`);
    return list;
  };
  if (existsSync(shapes)) counts.endpoint = readList(shapes).length;
  const updates = new Map<string, unknown[]>();
  for (const kind of ['change', 'outage'] as const) {
    const file = join(config.dataDir, kind + 's.json');
    if (!existsSync(file)) continue;
    const entries = readList(file);
    const keep = entries.filter((entry) => !isObject(entry) || entry.service !== service);
    counts[kind] = entries.length - keep.length;
    if (counts[kind]) updates.set(file, keep);
  }
  if (apply) {
    for (const f of files) unlinkSync(join(recordings, f.name));
    if (existsSync(shapes)) unlinkSync(shapes);
    for (const [file, entries] of updates) writeAtomic(file, entries);
  }
  return counts;
}
