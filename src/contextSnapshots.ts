import type { ContextLine } from './protocol';

interface PreviewDocument {
  readonly isClosed: boolean;
  readonly version: number;
  readonly lineCount: number;
  lineAt(line: number): { text: string };
}

interface Snapshot {
  id: number;
  version: number;
  lines: ContextLine[];
}

/** Reuse recent open documents without pinning every preview in the session.
 * Eviction only removes the cache entry, never a displayed or locked snapshot. */
export class ContextSnapshots {
  private readonly recent = new Map<PreviewDocument, Snapshot>();
  private rows = 0;
  private nextId = 0;

  constructor(private readonly maxDocuments = 8, private readonly maxRows = 100_000) {}

  release(document: PreviewDocument): void {
    const previous = this.recent.get(document);
    if (!previous) { return; }
    this.rows -= previous.lines.length;
    this.recent.delete(document);
  }

  releaseClosed(): void {
    for (const document of this.recent.keys()) {
      if (document.isClosed) { this.release(document); }
    }
  }

  get(document: PreviewDocument): Snapshot {
    let snapshot = this.recent.get(document);
    this.release(document);
    if (!snapshot || snapshot.version !== document.version) {
      const lines: ContextLine[] = [];
      for (let line = 0; line < document.lineCount; line++) {
        const text = document.lineAt(line).text;
        lines.push({ line, text: text.length > 4000 ? `${text.slice(0, 4000)}…` : text });
      }
      snapshot = { id: ++this.nextId, version: document.version, lines };
    }
    if (!document.isClosed && snapshot.lines.length <= this.maxRows) {
      this.recent.set(document, snapshot);
      this.rows += snapshot.lines.length;
      for (const oldest of this.recent.keys()) {
        if (this.recent.size <= this.maxDocuments && this.rows <= this.maxRows) { break; }
        this.release(oldest);
      }
    }
    return snapshot;
  }
}
