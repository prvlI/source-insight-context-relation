export type FileState = 'pending' | 'current' | 'skipped' | 'failed';
export type IndexPhase = 'idle' | 'disabled' | 'scanning' | 'building' | 'updating'
  | 'pending' | 'ready' | 'partial' | 'empty' | 'error';

export interface IndexStatus {
  phase: IndexPhase;
  total: number;
  current: number;
  skipped: number;
  failed: number;
  pending: number;
  percent: number;
  error?: string;
}

/** One entry per in-scope workspace file, never per declaration or open editor. */
export class IndexCoverage {
  private readonly files = new Map<string, FileState>();
  private counts = { current: 0, skipped: 0, failed: 0, pending: 0 };

  reset(keys: Iterable<string> = []): void {
    this.files.clear();
    this.counts = { current: 0, skipped: 0, failed: 0, pending: 0 };
    for (const key of keys) { this.set(key, 'pending'); }
  }

  has(key: string): boolean { return this.files.has(key); }

  set(key: string, state?: FileState): void {
    const previous = this.files.get(key);
    if (previous === state) { return; }
    if (previous) { this.counts[previous]--; }
    if (state) {
      this.files.set(key, state);
      this.counts[state]++;
    } else {
      this.files.delete(key);
    }
  }

  snapshot(phase?: IndexPhase, error?: string): IndexStatus {
    const total = this.files.size;
    const { current, pending } = this.counts;
    phase ??= !total ? 'empty' : pending ? 'pending' : current === total ? 'ready' : 'partial';
    // Never round incomplete coverage up to 100%, including the final merge step.
    const percent = phase === 'ready' ? 100
      : !total || phase === 'error' ? 0 : Math.min(99.9, Math.floor(current * 1000 / total) / 10);
    return { phase, total, ...this.counts, percent, error };
  }
}
