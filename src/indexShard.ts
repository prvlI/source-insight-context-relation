import { parseSourceFile, type CDecl, type CWord } from './cParser';

/** Do not clone or cache the entire source twice: lines and grouped words suffice. */
export type CFileModel = Omit<ReturnType<typeof parseSourceFile>, 'text' | 'words'>;

/** File-local reverse indexes are computed in the worker and saved with the parse. */
export interface FileShard {
  model: CFileModel;
  declarations: Map<string, CDecl[]>;
  occurrences: Map<string, CWord[]>;
}

function append<T extends { name: string }>(map: Map<string, T[]>, item: T): void {
  if (!item.name) { return; }
  const list = map.get(item.name);
  if (list) { list.push(item); } else { map.set(item.name, [item]); }
}

export function buildShard(uri: string, path: string, text: string): FileShard {
  const { words, text: _source, ...model } = parseSourceFile(uri, path, text);
  const declarations = new Map<string, CDecl[]>();
  const occurrences = new Map<string, CWord[]>();
  for (const decl of model.decls) {
    append(declarations, decl);
    for (const member of decl.members ?? []) { append(declarations, member); }
  }
  for (const word of words) { append(occurrences, word); }
  return { model, declarations, occurrences };
}

export interface IndexChanges {
  files: Set<string>;
  names: Set<string>;
}

export function changes(): IndexChanges {
  return { files: new Set(), names: new Set() };
}

export interface IndexedFile extends FileShard {
  version: number;
  digest: string;
}

/** Publish a shard in one synchronous step, touching only its distinct keys.
 * A Map per key lets removal unlink a file even for very common identifiers. */
export class ShardStore {
  readonly files = new Map<string, IndexedFile>();
  private readonly names = new Map<string, Map<CFileModel, CDecl[]>>();
  readonly occurrences = new Map<string, Map<CFileModel, CWord[]>>();

  /** An edited file is reinserted at the end of its Map. Order only the
   * matching files, not all their sites, before applying a result limit. */
  occurrencesFor(name: string): [CFileModel, CWord[]][] {
    return [...(this.occurrences.get(name) ?? [])].sort(([a], [b]) => a.uri.localeCompare(b.uri));
  }

  declarations(name: string) {
    const result: { model: CFileModel; decl: CDecl }[] = [];
    this.names.get(name)?.forEach((decls, model) => {
      for (const decl of decls) { result.push({ model, decl }); }
    });
    return result;
  }

  replace(key: string, next: IndexedFile | undefined, delta: IndexChanges): void {
    const prev = this.files.get(key);
    if (!prev && !next) { return; }
    delta.files.add(key);
    const update = <T>(index: Map<string, Map<CFileModel, T[]>>, old?: Map<string, T[]>, fresh?: Map<string, T[]>) => {
      if (prev && old) {
        for (const name of old.keys()) {
          delta.names.add(name);
          const bucket = index.get(name)!;
          bucket.delete(prev.model);
          if (!bucket.size) { index.delete(name); }
        }
      }
      if (next && fresh) {
        for (const [name, entries] of fresh) {
          delta.names.add(name);
          let bucket = index.get(name);
          if (!bucket) { bucket = new Map(); index.set(name, bucket); }
          bucket.set(next.model, entries);
        }
      }
    };
    update(this.names, prev?.declarations, next?.declarations);
    update(this.occurrences, prev?.occurrences, next?.occurrences);
    if (next) { this.files.set(key, next); } else { this.files.delete(key); }
  }

  clear(): void {
    this.files.clear();
    this.names.clear();
    this.occurrences.clear();
  }
}
