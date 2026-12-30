import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import type { Config, Mode } from './config.ts';
import type { Journal } from './journal.ts';
import { createScrubber, type Scrubber } from './scrub.ts';
import type { Entry } from './memory.ts';
import { changeJournal, createServices, outageJournal, type Change, type Outage, type Service } from './recorder.ts';
import type { Endpoint, Recording } from './store.ts';
import { sha256 } from './util.ts';

const SCHEMA = `
  create sequence if not exists understub_version;
  create table if not exists understub_items (
    kind text not null,
    service text not null,
    key text not null,
    data text not null,
    version bigint not null default nextval('understub_version'),
    updated_at timestamptz not null default now(),
    primary key (kind, service, key)
  );
  create index if not exists understub_items_version on understub_items (version)`;
/** Any fixed number: whoever holds this lock is the only one writing. */
const LOCK = 7_355_608;
const PAGE = 50;
const BATCH = 200;
const POLL_MS = 1000;
/** How long a mocked request may wait for the newest changes from other instances. */
const PATIENCE_MS = 500;
const KEEP = { memory: 1000, outage: 200, change: 200 };

type Kind = 'forget' | 'state' | 'mode' | 'recording' | 'endpoint' | 'memory' | 'outage' | 'change';

interface Row {
  kind: Kind;
  service: string;
  data: string;
  version: string;
}

interface Dirty {
  kind: Kind;
  service: string;
  key: string;
  /** Read when it is sent. Undefined if it is gone by then. */
  value: () => unknown;
  undo?: () => void;
}

export interface Hooks {
  /** Another instance found out that a service is down, or back. */
  down(svc: Service, reason: string, atStart: boolean): void;
  up(svc: Service): void;
  mode(svc: Service, mode: Mode): void;
}

export const outageKey = (o: Outage) => `${o.service} ${o.startedAt}`;
export const changeKey = (c: Change) => [c.service, c.endpoint, c.path, c.kind, c.source].join(' ');

export interface Stores {
  services: Service[];
  outages: Journal<Outage>;
  changes: Journal<Change>;
  shared?: Shared;
}

const working = new Set<string>();
const discard = (dir: string) => rmSync(dir, { recursive: true, force: true });

/** With a database, the local files are only a working copy, in a folder that goes away afterwards. */
export function openStores(config: Config, log: (line: string) => void = console.log): Stores {
  if (!config.database) return { services: createServices(config), outages: outageJournal(config), changes: changeJournal(config) };
  const dataDir = mkdtempSync(join(tmpdir(), 'understub-'));
  // Recordings should not stay behind when a command fails halfway, or when a delayed save comes after closing.
  if (!working.size) process.once('exit', () => working.forEach(discard));
  working.add(dataDir);
  const local = { ...config, dataDir };
  const stores = { services: createServices(local), outages: outageJournal(local), changes: changeJournal(local) };
  return { ...stores, shared: new Shared(config, stores, dataDir, log) };
}

/**
 * Keeps several instances in step through Postgres. Requests are always answered from each instance's own
 * copy, so a slow or missing database never holds up live traffic.
 *
 * Every row gets a rising version, and instances ask for what is newer than the last one they saw. Writers
 * take a lock, so versions become visible in order and none is skipped.
 */
export class Shared {
  hooks?: Hooks;
  private pool?: Pool;
  private url: string;
  private max: number;
  private scrub: Scrubber;
  private stores: Omit<Stores, 'shared'>;
  private dir: string;
  private log: (line: string) => void;
  private dirty = new Map<string, Dirty>();
  private cursor = '0';
  private prepared = false;
  private loaded = false;
  private problem?: string;
  private prunedAt = 0;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private queued?: Promise<void>;
  private closed = false;

  constructor(config: Config, stores: Omit<Stores, 'shared'>, dir: string, log: (line: string) => void) {
    this.url = config.database!;
    this.scrub = createScrubber(config.redact);
    this.max = config.maxRecordings;
    this.stores = stores;
    this.dir = dir;
    this.log = log;
    for (const svc of stores.services) {
      const service = svc.config.name;
      svc.store.onRecording = (key) => {
        this.mark({ kind: 'recording', service, key, value: () => {
          const recording = svc.store.find(key);
          return recording && { key, recording };
        } });
      };
      svc.store.onEndpoint = (id) => {
        const item: Dirty = { kind: 'endpoint', service, key: id, value: () => {
          const delta = svc.store.takeDelta(id);
          item.undo = () => delta && svc.store.restoreDelta(id, delta);
          return svc.store.endpoint(id);
        } };
        this.mark(item);
      };
      svc.memory.onSet = (key) => {
        this.mark({ kind: 'memory', service, key, value: () => {
          const entry = svc.memory.entry(key);
          return entry && { key, entry };
        } });
      };
      svc.memory.onClear = () => this.mark({ kind: 'forget', service, key: '', value: () => ({}) });
    }
    stores.outages.onChange = (o) => this.mark({ kind: 'outage', service: o.service, key: outageKey(o), value: () => o });
    stores.changes.onChange = (c) => this.mark({ kind: 'change', service: c.service, key: changeKey(c), value: () => c });
  }

  get status() {
    return { connected: this.loaded && !this.problem, problem: this.problem ?? null };
  }

  state(svc: Service, down: boolean, reason?: string): void {
    this.mark({ kind: 'state', service: svc.config.name, key: '', value: () => ({ down, reason }) });
  }

  mode(svc: Service): void {
    // The configured mode is stored too: after a change of the config, the config counts again.
    this.mark({ kind: 'mode', service: svc.config.name, key: '', value: () => ({ mode: svc.mode, configured: svc.config.mode }) });
  }

  private mark(d: Dirty): void {
    this.dirty.set(`${d.kind} ${d.service} ${d.key}`, d);
  }

  /** Loads what is known. Without a database it gives up after a moment, and keeps trying in the background. */
  async start(): Promise<void> {
    await this.sync();
    if (!this.closed) this.schedule();
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.sync().then(() => this.closed || this.schedule()), POLL_MS);
    this.timer.unref();
  }

  /** For mocked requests: also sees what other instances did a moment ago. */
  async catchUp(): Promise<void> {
    if (this.problem || !this.loaded) return;
    let timer: NodeJS.Timeout;
    await Promise.race([this.sync(), new Promise((ok) => { timer = setTimeout(ok, PATIENCE_MS); })]);
    clearTimeout(timer!);
  }

  /** Never rejects. Callers that come in during a run share the next one, which sees everything up to now. */
  sync(): Promise<void> {
    if (!this.running) {
      this.running = this.run().finally(() => { this.running = undefined; });
      return this.running;
    }
    this.queued ??= this.running.then(() => {
      this.queued = undefined;
      return this.sync();
    });
    return this.queued;
  }

  private async run(): Promise<void> {
    try {
      this.pool ??= await this.connect();
      if (!this.prepared) {
        await this.locked((c) => c.query(SCHEMA));
        this.prepared = true;
      }
      await this.read(this.pool);
      this.loaded = true;
      while (this.dirty.size) await this.write();
      if (Date.now() - this.prunedAt > 60_000) await this.prune();
      if (this.problem) this.log('* database is back');
      this.problem = undefined;
    } catch (e) {
      const { code, message } = e as Error & { code?: string };
      if (!this.problem) this.log(`! database: ${message || code}; working from memory until it is back`);
      this.problem = message || code || 'unknown problem';
      this.prepared = false;
    }
  }

  private async connect(): Promise<Pool> {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: this.url, max: 2, connectionTimeoutMillis: 3000, query_timeout: 10_000, application_name: 'understub' });
    // An idle connection that breaks must not take the process down; the next query reports the problem.
    pool.on('error', () => {});
    return pool;
  }

  private async locked<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool!.connect();
    let broken = true;
    try {
      await c.query('begin');
      await c.query("set local lock_timeout = '5s'");
      await c.query('select pg_advisory_xact_lock($1)', [LOCK]);
      const result = await work(c);
      await c.query('commit');
      broken = false;
      return result;
    } finally {
      // After a failure the connection may be mid-transaction, so it is not used again.
      c.release(broken);
    }
  }

  private async read(from: Pool | PoolClient): Promise<void> {
    for (;;) {
      const { rows } = await from.query<Row>(
        'select kind, service, data, version from understub_items where version > $1 order by version limit $2', [this.cursor, PAGE]);
      for (const row of rows) {
        try {
          this.receive(row);
        } catch (e) {
          this.log(`! database: skipped a damaged ${row.kind} of ${row.service}: ${(e as Error).message}`);
        }
        this.cursor = row.version;
      }
      if (rows.length < PAGE) return;
    }
  }

  private receive(row: Row): void {
    const svc = this.stores.services.find((s) => s.config.name === row.service);
    if (!svc) return;
    const data = JSON.parse(row.data);
    const pending = (key: string) => this.dirty.has(`${row.kind} ${row.service} ${key}`);
    switch (row.kind) {
      case 'recording': {
        const { key, recording } = data as { key: string; recording: Recording };
        if (!pending(key)) svc.store.receive(key, recording);
        return;
      }
      case 'endpoint':
        return svc.store.receiveEndpoint(data as Endpoint);
      case 'memory': {
        const { key, entry } = data as { key: string; entry: Entry };
        if (!pending(key)) {
          // Older releases may have stored unsanitized updates.
          entry.value = this.scrub.json(entry.value) as Entry['value'];
          svc.memory.receive(key, entry);
        }
        return;
      }
      case 'forget':
        return svc.memory.forget();
      case 'state':
        if (pending('')) return;
        return data.down ? this.hooks?.down(svc, data.reason, !this.loaded) : this.hooks?.up(svc);
      case 'mode':
        if (!pending('') && data.configured === svc.config.mode && data.mode !== svc.mode) this.hooks?.mode(svc, data.mode);
        return;
      case 'outage': {
        const theirs = data as Outage;
        const { entries } = this.stores.outages;
        let mine = entries.find((o) => outageKey(o) === outageKey(theirs));
        if (!mine && !theirs.endedAt) {
          // Two instances often notice an outage at the same moment. Whoever saved it first wins.
          mine = entries.find((o) => o.service === theirs.service && !o.endedAt && pending(outageKey(o)));
          if (mine) this.dirty.delete(`outage ${mine.service} ${outageKey(mine)}`);
        }
        if (!mine) return this.stores.outages.receive(theirs, (o) => o.startedAt);
        const more = mine.endpoints.filter((e) => !theirs.endpoints.includes(e));
        Object.assign(mine, theirs, { endpoints: [...theirs.endpoints, ...more] });
        if (more.length) this.stores.outages.changed(mine);
        return;
      }
      case 'change': {
        const theirs = data as Change;
        const mine = this.stores.changes.entries.find((c) => changeKey(c) === changeKey(theirs));
        if (!mine) return this.stores.changes.receive(theirs, (c) => c.firstSeen);
        mine.firstSeen = theirs.firstSeen < mine.firstSeen ? theirs.firstSeen : mine.firstSeen;
        mine.lastSeen = theirs.lastSeen > mine.lastSeen ? theirs.lastSeen : mine.lastSeen;
      }
    }
  }

  private async write(): Promise<void> {
    let batch: [string, Dirty][] = [];
    try {
      const cursor = await this.locked(async (c) => {
        // With the lock held nobody else can add anything, so shapes merge with the very latest ones.
        await this.read(c);
        batch = [...this.dirty].sort(([, a], [, b]) => Number(b.kind === 'forget') - Number(a.kind === 'forget')).slice(0, BATCH);
        const items = batch.flatMap(([id, d]) => {
          this.dirty.delete(id);
          const value = d.value();
          // Keys can be longer than an index allows, so they are hashed.
          return value === undefined ? [] : [{ ...d, key: sha256(d.key).slice(0, 40), data: JSON.stringify(value) }];
        });
        const forgotten = items.filter((i) => i.kind === 'forget').map((i) => i.service);
        if (forgotten.length) await c.query("delete from understub_items where kind = 'memory' and service = any($1)", [forgotten]);
        let last = this.cursor;
        // One at a time keeps versions in this order, and each statement small.
        for (const i of items) {
          const { rows } = await c.query<{ version: string }>(
            `insert into understub_items (kind, service, key, data) values ($1, $2, $3, $4)
             on conflict (kind, service, key) do update set data = excluded.data, version = excluded.version, updated_at = now()
             returning version`, [i.kind, i.service, i.key, i.data]);
          last = rows[0]!.version;
        }
        return last;
      });
      this.cursor = cursor;
    } catch (e) {
      for (const [id, d] of batch) {
        d.undo?.();
        if (!this.dirty.has(id)) this.dirty.set(id, d);
      }
      throw e;
    }
  }

  private async prune(): Promise<void> {
    for (const { config: { name } } of this.stores.services) {
      for (const [kind, max] of Object.entries({ recording: this.max, ...KEEP })) {
        await this.pool!.query(
          `delete from understub_items where kind = $1 and service = $2 and version <= (
             select version from understub_items where kind = $1 and service = $2 order by version desc offset $3 limit 1)`, [kind, name, max]);
      }
    }
    this.prunedAt = Date.now();
  }

  /** Saves what is left. Returns the problem if that did not work. */
  async close(): Promise<string | undefined> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.sync();
    await this.pool?.end().catch(() => {});
    discard(this.dir);
    return this.problem;
  }
}
