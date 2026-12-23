import type { TextDocumentContentChangeEvent, Uri } from 'vscode';

export interface Bookmark {
  uri: string;
  line: number;
  name?: string;
}

type FileLocation = Pick<Uri, 'scheme' | 'authority' | 'path'>;

/** Empty suffix means the file itself; a folder match must end at a path boundary. */
export function bookmarkSuffix(file: FileLocation, root: FileLocation): string | undefined {
  if (file.scheme !== root.scheme || file.authority !== root.authority) {
    return undefined;
  }
  const path = root.path.replace(/\/$/, '');
  const prefix = file.path.slice(0, path.length);
  const ignoreCase = process.platform === 'win32' && file.scheme === 'file';
  if (ignoreCase ? prefix.toLowerCase() !== path.toLowerCase() : prefix !== path) {
    return undefined;
  }
  const suffix = file.path.slice(path.length);
  return suffix === '' || suffix.startsWith('/') ? suffix : undefined;
}

type LineChange = Pick<TextDocumentContentChangeEvent, 'rangeOffset' | 'rangeLength' | 'text'> & {
  range: { start: { line: number; character: number }; end: { line: number } };
};

export class BookmarkStore {
  readonly byFile = new Map<string, Map<number, Bookmark>>();

  all(): Bookmark[] {
    return Array.from(this.byFile.values()).flatMap(lines => Array.from(lines.values()));
  }

  put(mark: Bookmark): void {
    let lines = this.byFile.get(mark.uri);
    if (!lines) {
      lines = new Map();
      this.byFile.set(mark.uri, lines);
    }
    lines.set(mark.line, mark);
  }

  remove(mark: Bookmark): void {
    const lines = this.byFile.get(mark.uri);
    if (lines?.get(mark.line) !== mark) {
      return;
    }
    lines.delete(mark.line);
    if (!lines.size) {
      this.byFile.delete(mark.uri);
    }
  }

  /** Resolve the whole batch against the original paths, including swaps and folder moves. */
  remapFiles(resolve: (uri: string) => string | undefined): boolean {
    const moved: Bookmark[] = [];
    let changed = false;
    for (const [uri, lines] of this.byFile) {
      const next = resolve(uri);
      if (next === uri) {
        continue;
      }
      changed = true;
      this.byFile.delete(uri);
      if (next) {
        for (const mark of lines.values()) {
          mark.uri = next;
          moved.push(mark);
        }
      }
    }
    moved.forEach(mark => this.put(mark));
    return changed;
  }

  // Even when a bulk edit preserves line numbers, VS Code may have moved the gutter ranges.
  moveLines(uri: string, changes: readonly LineChange[], lineCount: number): 'skip' | 'redraw' | 'moved' {
    const lines = this.byFile.get(uri);
    if (!lines?.size) {
      return 'skip';
    }
    const edits = changes
      .filter(({ range, text }) => range.start.line !== range.end.line || /[\r\n]/.test(text))
      .sort((a, b) => a.rangeOffset - b.rangeOffset)
      .map(({ range, rangeLength, text }) => ({
        start: range.start.line,
        end: range.end.line,
        beforeLine: range.start.character === 0 && rangeLength === 0,
        added: text.match(/\r\n|\r|\n/g)?.length ?? 0,
      }));
    if (!edits.length) {
      return 'skip';
    }

    // Changes share the pre-edit coordinate system. Sweep once, even for large multi-cursor edits.
    const marks = Array.from(lines.values()).sort((a, b) => a.line - b.line);
    let shift = 0;
    let index = 0;
    let changed = false;
    lines.clear();
    for (const mark of marks) {
      let line = mark.line;
      while (index < edits.length) {
        const edit = edits[index];
        if (line < edit.start || (line === edit.start && !edit.beforeLine)) {
          break;
        }
        if (line < edit.end) {
          // Preserve relative lines on a bulk replacement; fold deletions onto the join.
          line = Math.min(line, edit.start + edit.added);
          break;
        }
        shift += edit.added - (edit.end - edit.start);
        index++;
      }
      const next = Math.min(line + shift, lineCount - 1);
      changed ||= next !== mark.line;
      mark.line = next;
      // When lines join, keep the later (surviving) line's bookmark.
      lines.set(next, mark);
    }
    return changed ? 'moved' : 'redraw';
  }
}
