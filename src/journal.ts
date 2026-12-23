import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const writeAtomic = (file: string, data: unknown): void => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
};

/** A short list of things that happened, newest last, kept as a readable JSON file. */
export class Journal<T> {
  readonly entries: T[] = [];
  private file: string;
  private max: number;
  private timer?: NodeJS.Timeout;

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
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    this.changed();
  }

  /** Call after editing an entry in place. */
  changed(): void {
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
