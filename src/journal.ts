import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const writeAtomic = (file: string, data: unknown): void => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
};

/** A short list of things that happened, newest last, kept as a readable JSON file. */
export class Journal<T> {
  readonly entries: T[] = [];
  private file: string;
  private max: number;
  private timer?: NodeJS.Timeout;
  /** Set when a database is shared with other instances. */
  onChange?: (entry: T) => void;

  constructor(file: string, max = 200) {
    this.file = file;
    this.max = max;
    try {
      const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) this.entries.push(...saved);
    } catch { /* none yet, or damaged: a history is not worth failing over */ }
  }

  add(entry: T): void {
    this.entries.push(entry);
    this.trim();
    this.changed(entry);
  }

  /** Takes over an entry that another instance added, in its place by time. */
  receive(entry: T, time: (e: T) => string): void {
    this.entries.push(entry);
    this.entries.sort((a, b) => time(a).localeCompare(time(b)));
    this.trim();
  }

  private trim(): void {
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
  }

  /** Call after editing an entry in place. */
  changed(entry: T): void {
    this.onChange?.(entry);
    this.timer ??= setTimeout(() => this.flush(), 1000).unref();
  }

  flush(): void {
    clearTimeout(this.timer);
    if (!this.timer) return;
    this.timer = undefined;
    try {
      writeAtomic(this.file, this.entries);
    } catch (e) {
      console.error(`understub: could not save ${this.file}: ${(e as Error).message}`);
    }
  }
}
