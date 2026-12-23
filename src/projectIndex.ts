import * as vscode from 'vscode';
import { IndexCoverage, type IndexPhase, type IndexStatus } from './indexCoverage';
import { EXCLUDE_GLOB, isFontOrXml } from './indexExclude';
import { IndexClient } from './indexClient';
import { changes, ShardStore, type CFileModel, type IndexChanges } from './indexShard';
import { IndexScope, SOURCE_GLOB, watchGitHead } from './indexWatch';
import {
  classifyCUse,
  classifyVariableUse,
  findWordAtLine,
  isHeaderPath,
  isIndexablePath,
  type CDecl,
  type CKind,
  type CUseRole,
  type CWord,
} from './cParser';
import type { SourceLocation } from './protocol';

export interface IndexedDecl {
  decl: CDecl;
  model: CFileModel;
}

export interface CResolution {
  decl: CDecl;
  model: CFileModel;
  alternatives: CDecl[];
  word: string;
  /** Set when the cursor is on `p->field` / `s.field`. */
  memberAccess?: {
    ownerName: string;
    member: string;
    operator: '.' | '->';
  };
}

export interface CTypeTarget {
  name: string;
  decl?: CDecl;
  model?: CFileModel;
  isPointer: boolean;
  /** Set for typedef aliases that add an extra pointer level. */
  aliasPointer: boolean;
}

export interface CInstanceEntry {
  decl: CDecl;
  model: CFileModel;
  isPointer: boolean;
  isField: boolean;
}

export interface CReferenceEntry {
  location: SourceLocation;
  role: CUseRole | 'declaration';
  lineText: string;
  owner?: CDecl;
  ownerModel?: CFileModel;
  ownerName: string;
}

export interface CDeclarationEntry {
  decl: CDecl;
  model: CFileModel;
  role: 'definition' | 'declaration';
}

export interface CMemberUseEntry {
  member: string;
  operator: '.' | '->';
  field?: CDecl;
  sites: Array<{ location: SourceLocation; role: 'read' | 'write' }>;
}

export function declLocation(decl: CDecl): SourceLocation {
  return {
    uri: decl.fileUri,
    startLine: decl.line,
    startCharacter: decl.nameStart,
    endLine: decl.line,
    endCharacter: decl.nameEnd,
  };
}

export function declKey(decl: CDecl): string {
  return `${decl.fileUri}:${decl.line}:${decl.nameStart}:${decl.kind}:${decl.name}`;
}

function uriPath(uri: string): string {
  try {
    return vscode.Uri.parse(uri).fsPath;
  } catch {
    return uri;
  }
}

function folderOf(uri: string): string {
  const path = uriPath(uri).replace(/\\/g, '/');
  const index = path.lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : path;
}

function isSameKindFamily(a: CKind, b: CKind): boolean {
  const functions: CKind[] = ['function', 'prototype'];
  const variables: CKind[] = ['variable', 'field'];
  const types: CKind[] = ['struct', 'union', 'enum', 'typedef'];
  return (functions.includes(a) && functions.includes(b))
    || (variables.includes(a) && variables.includes(b))
    || (types.includes(a) && types.includes(b))
    || a === b;
}

interface IndexTiming {
  memory: number;
  disk: number;
  parsed: number;
  workerMs: number;
  publishMs: number;
  cacheErrors: number;
}

export class ProjectIndex implements vscode.Disposable {
  private readonly store = new ShardStore();
  private readonly models = this.store.files;
  private readonly client = new IndexClient();
  private forceRebuild = false;
  private indexPromise: Promise<void> | undefined;
  private ready = false;
  private disposed = false;
  private readonly watchers: vscode.Disposable[] = [];
  private readonly coverage = new IndexCoverage();
  private readonly scope = new IndexScope();
  private readonly progress = new vscode.EventEmitter<IndexStatus>();
  private readonly updated = new vscode.EventEmitter<IndexChanges | undefined>();
  readonly onProgress = this.progress.event;
  readonly onUpdated = this.updated.event;
  private status = this.coverage.snapshot(this.enabled ? 'idle' : 'disabled');
  private readonly pending = new Map<string, vscode.Uri>();
  private rescan = false;
  private timer?: NodeJS.Timeout;
  private lastReport = 0;

  get indexStatus(): IndexStatus { return this.status; }
  private get enabled(): boolean {
    return vscode.workspace.getConfiguration('sourceInsight').get<boolean>('enableProjectIndex') !== false;
  }

  constructor(private readonly log: (message: string) => void, private readonly cacheDir?: string) {
    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    const rescan = () => this.requestScan();
    this.watchers.push(
      this.progress, this.updated, watcher,
      watcher.onDidChange(uri => this.queue(uri)),
      watcher.onDidCreate(uri => this.queue(uri)),
      watcher.onDidDelete(uri => this.queue(uri)),
      watchGitHead(rescan, log, files => files.forEach(uri => this.queue(uri))),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.scope.reset();
        rescan();
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        const rulesChanged = event.affectsConfiguration('sourceInsight.indexExclude');
        if (rulesChanged) { this.scope.reset(); }
        if (rulesChanged || event.affectsConfiguration('sourceInsight.enableProjectIndex') ||
            event.affectsConfiguration('sourceInsight.maxIndexFileSize')) {
          this.requestScan(true);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({document, contentChanges}) => {
        if (contentChanges.length && this.isSupportedDocument(document)) { this.queue(document.uri, 800); }
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        const key = document.uri.toString();
        if (this.isSupportedDocument(document) && (this.pending.has(key) || this.models.get(key)?.version !== -1)) {
          this.queue(document.uri);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (!this.isSupportedDocument(document)) { return; }
        if (this.enabled && vscode.workspace.getWorkspaceFolder(document.uri)) {
          this.queue(document.uri);
        } else if (this.ready) {
          void this.loadDocument(document);
        }
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (this.ready && this.isSupportedDocument(document) && !this.models.has(document.uri.toString())) {
          if (this.enabled && vscode.workspace.getWorkspaceFolder(document.uri)) {
            if (!this.coverage.has(document.uri.toString())) { this.queue(document.uri); }
          } else { void this.loadDocument(document); }
        }
      }),
      vscode.workspace.onDidCreateFiles(event => event.files.forEach(uri => this.queue(uri))),
      vscode.workspace.onDidDeleteFiles(event => event.files.forEach(uri => this.queue(uri))),
      vscode.workspace.onDidRenameFiles(event => {
        for (const { oldUri, newUri } of event.files) {
          this.queue(oldUri);
          this.queue(newUri);
          if (!isIndexablePath(oldUri.fsPath) && !isIndexablePath(newUri.fsPath) &&
              [...this.models.keys()].some(key => key.startsWith(`${oldUri.toString()}/`))) {
            rescan();
          }
        }
      }),
    );
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.pending.clear();
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers.length = 0;
    this.client.dispose();
    this.store.clear();
  }

  isSupportedDocument(document: vscode.TextDocument): boolean {
    if (document.uri.scheme !== 'file') {
      return false;
    }
    return isIndexablePath(document.uri.fsPath) && !isFontOrXml(document.uri.fsPath);
  }

  isReady(): boolean {
    return this.ready;
  }

  isExcluded(uri: vscode.Uri): boolean {
    return isFontOrXml(uri.fsPath) || this.scope.excluded(uri);
  }

  private report(phase?: IndexPhase, throttle = false, error?: string): void {
    if (this.disposed) { return; }
    const now = Date.now();
    if (throttle && now - this.lastReport < 100 && phase === this.status.phase) { return; }
    this.lastReport = now;
    this.status = this.coverage.snapshot(phase, error);
    this.progress.fire(this.status);
  }

  private queue(uri: vscode.Uri, delay = 350): void {
    if (this.disposed || (!this.ready && !this.indexPromise) || !isIndexablePath(uri.fsPath)
        || uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(uri)
        || this.isExcluded(uri) || !this.enabled) { return; }
    const key = uri.toString();
    this.pending.set(key, uri);
    this.coverage.set(key, 'pending');
    if (!this.indexPromise && !this.rescan) { this.report('pending', true); }
    this.schedule(delay);
  }

  private requestScan(configChanged = false): void {
    if (this.disposed) { return; }
    if (!this.ready && !this.indexPromise) {
      if (configChanged) { this.report(this.enabled ? 'idle' : 'disabled'); }
      return;
    }
    if (!configChanged && !this.enabled) { return; }
    this.rescan = true;
    this.report('scanning');
    this.schedule(500);
  }

  private schedule(delay: number): void {
    if (this.indexPromise) { return; }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.runQueue().catch(error => this.log(`Index update failed: ${String(error)}`));
    }, delay);
  }

  async ensureIndexed(): Promise<void> {
    if (this.disposed) { return; }
    if (this.indexPromise) { return this.indexPromise; }
    if (!this.ready) { this.rescan = true; }
    if (this.rescan || this.pending.size) { await this.runQueue(); }
  }

  async rebuild(): Promise<void> {
    if (this.disposed) { return; }
    this.rescan = this.forceRebuild = true;
    await this.runQueue();
  }

  /** A single writer drains changes received during discovery, parsing and branch switches. */
  private runQueue(): Promise<void> {
    if (this.indexPromise) { return this.indexPromise; }
    clearTimeout(this.timer);
    this.indexPromise = this.drain().catch(error => {
      this.ready = false;
      this.report('error', false, String(error));
      throw error;
    }).finally(() => { this.indexPromise = undefined; });
    return this.indexPromise;
  }

  private async drain(): Promise<void> {
    const started = Date.now();
    const delta = changes();
    const stats: IndexTiming = { memory: 0, disk: 0, parsed: 0, workerMs: 0, publishMs: 0, cacheErrors: 0 };
    let reset = false;
    let scanned = false;
    while (!this.disposed && (this.rescan || this.pending.size)) {
      const full = this.rescan;
      const force = this.forceRebuild;
      reset ||= force || !this.enabled;
      this.rescan = false;
      let files = [...this.pending.values()];
      this.pending.clear();
      if (full) {
        scanned = true;
        this.coverage.reset();
        this.report('scanning');
        // Prune built-in directories during discovery, then use the same folder-specific
        // matcher as file events and provider results before counting or reading any file.
        files = this.enabled ? (await vscode.workspace.findFiles(SOURCE_GLOB, EXCLUDE_GLOB))
          .filter(uri => !this.isExcluded(uri)) : [];
        if (this.disposed) { return; }
        this.coverage.reset(files.map(uri => uri.toString()));
        for (const key of this.models.keys()) {
          if (!this.coverage.has(key)) { this.store.replace(key, undefined, delta); }
        }
        for (const key of this.pending.keys()) { this.coverage.set(key, 'pending'); }
      }
      await this.parseBatch(files, full ? 'building' : 'updating', force, delta, stats);
      if (!this.rescan) { this.forceRebuild = false; }
    }
    if (this.disposed) { return; }
    this.ready = true;
    this.report(this.enabled ? undefined : 'disabled');
    this.log(`C index ${this.status.phase}: ${this.status.current}/${this.status.total} files, `
      + `${this.status.skipped} skipped, ${this.status.failed} failed in ${Date.now() - started}ms.`);
    if (vscode.workspace.getConfiguration('sourceInsight').get<boolean>('performanceLogging')) {
      this.log(`[perf] index ${Date.now() - started}ms changed=${delta.files.size} parsed=${stats.parsed} `
        + `disk=${stats.disk} unchanged=${stats.memory} worker=${stats.workerMs.toFixed(1)}ms `
        + `publish=${stats.publishMs.toFixed(1)}ms cacheErrors=${stats.cacheErrors}`);
    }
    // Exclusion changes can affect provider-only files (e.g. .cpp) even if
    // every C shard was reused. An empty delta still refreshes provider trees.
    if (reset || scanned || delta.files.size) { this.updated.fire(reset ? undefined : delta); }
  }

  private async parseBatch(files: vscode.Uri[], phase: 'building' | 'updating', force: boolean,
    delta: IndexChanges, stats: IndexTiming): Promise<void> {
    this.report(phase);
    const maxSize = Math.max(65536, vscode.workspace.getConfiguration('sourceInsight')
      .get<number>('maxIndexFileSize') ?? 2 * 1024 * 1024);
    const docs = new Map(vscode.workspace.textDocuments.map(doc => [doc.uri.toString(), doc]));
    let cursor = 0;
    const processNext = async () => {
      while (!this.disposed && !this.rescan && cursor < files.length) {
        const uri = files[cursor++];
        const key = uri.toString();
        const doc = docs.get(key);
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (this.pending.has(key) || this.disposed) { continue; }
          const dirty = doc?.isDirty && !doc.isClosed;
          const buffer = dirty ? doc.getText() : undefined;
          const size = buffer === undefined ? stat.size : Buffer.byteLength(buffer, 'utf8');
          if (size > maxSize) {
            this.store.replace(key, undefined, delta);
            this.coverage.set(key, 'skipped');
          } else {
            const source = buffer ?? await vscode.workspace.fs.readFile(uri);
            if (this.pending.has(key) || this.disposed) { continue; }
            const prev = this.models.get(key);
            const version = dirty ? doc.version : -1;
            const result = await this.client.index({
              uri: key, path: uri.fsPath, source, force, cacheDir: this.cacheDir,
              previous: prev?.digest,
              wasDirty: Boolean(this.cacheDir && !dirty && prev && prev.version !== -1),
            });
            stats[result.source]++;
            stats.workerMs += result.elapsed;
            if (result.cacheError && ++stats.cacheErrors === 1) { this.log(`Index cache: ${result.cacheError}`); }
            if (this.pending.has(key) || this.disposed || this.rescan) { continue; }
            const start = performance.now();
            if (result.shard && (force || prev?.digest !== result.digest)) {
              this.store.replace(key, { ...result.shard, version, digest: result.digest }, delta);
            } else if (prev) { prev.version = version; }
            stats.publishMs += performance.now() - start;
            this.coverage.set(key, 'current');
          }
        } catch (error) {
          if (this.pending.has(key) || this.disposed) { continue; }
          this.store.replace(key, undefined, delta);
          if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
            this.coverage.set(key, undefined);
          } else {
            this.coverage.set(key, 'failed');
            this.log(`Index file failed: ${uri.fsPath}: ${String(error)}`);
          }
        }
        this.report(phase, true);
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, files.length) }, processNext));
  }

  private async loadDocument(document: vscode.TextDocument): Promise<void> {
    if (!this.isSupportedDocument(document) || this.isExcluded(document.uri)) {
      return;
    }
    const key = document.uri.toString();
    if (this.models.get(key)?.version === document.version) {
      return;
    }
    try {
      const version = document.version;
      const result = await this.client.index({ uri: key, path: document.uri.fsPath, source: document.getText() });
      if (this.disposed || document.version !== version || document.isClosed || !result.shard ||
          this.isExcluded(document.uri) || (this.enabled && vscode.workspace.getWorkspaceFolder(document.uri))) { return; }
      const delta = changes();
      this.store.replace(key, { ...result.shard, version, digest: result.digest }, delta);
      this.updated.fire(delta);
    } catch (error) {
      this.log(`Load document failed: ${key}: ${String(error)}`);
    }
  }

  private async ensureModel(uri: vscode.Uri): Promise<CFileModel | undefined> {
    const key = uri.toString();
    if (this.isExcluded(uri)) {
      // Explicit queries can inspect this buffer, but must never publish it to other lookups.
      const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === key);
      if (!open || isFontOrXml(uri.fsPath)) { return undefined; }
      return (await this.client.index({ uri: key, path: uri.fsPath, source: open.getText() })).shard?.model;
    }
    const existing = this.models.get(key);
    // Managed files are read only by the queue. Reopening a clean editor here could
    // resurrect pre-checkout text or bypass the size limit for a skipped file.
    if (this.enabled && vscode.workspace.getWorkspaceFolder(uri)) { return existing?.model; }
    if (existing) {
      const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === key);
      if (open && open.version !== existing.version) {
        await this.loadDocument(open);
      }
      return this.models.get(key)?.model;
    }
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      await this.loadDocument(document);
      return this.models.get(key)?.model;
    } catch (error) {
      this.log(`Open document failed: ${key}: ${String(error)}`);
      return undefined;
    }
  }

  /* -------------------------------------------------------------- resolution */

  async resolveAt(
    uri: vscode.Uri,
    line: number,
    character: number,
    options: { enclosing?: boolean; word?: string } = {},
  ): Promise<CResolution | undefined> {
    await this.ensureIndexed();
    const model = await this.ensureModel(uri);
    if (!model) {
      return undefined;
    }
    if (options.enclosing) {
      const owner = this.ownerAt(model, line);
      if (owner) {
        const decl = model.decls.find((entry) => (
          entry.name === owner.name && entry.kind === owner.kind
          && (entry.kind !== 'function' || entry.isDefinition)
        ));
        if (decl) {
          return {
            decl,
            model,
            alternatives: [decl],
            word: decl.name,
          };
        }
      }
    }
    // Exact declaration name position (including struct / enum members).
    const exact = this.findDeclAt(model.decls, line, character)
      ?? model.decls
        .filter((decl) => decl.line === line
          && character >= decl.nameStart
          && character <= decl.nameEnd)
        .sort((a, b) => (a.nameEnd - a.nameStart) - (b.nameEnd - b.nameStart))[0];
    if (exact) {
      return {
        decl: exact,
        model,
        alternatives: this.alternativesFor(exact, model),
        word: exact.name,
      };
    }
    // Member access (`p->state`, `cfg.state`, `(*p).state`).
    const member = model.memberAccesses.find((entry) => (
      entry.line === line
      && character >= entry.memberStart
      && character <= entry.memberEnd
    ));
    if (member) {
      const ownerResolution = this.resolveNameInModel(model, member.owner, uri.toString(), line);
      if (ownerResolution) {
        const target = this.resolveTypeTarget(ownerResolution.decl);
        const field = target.decl?.members?.find((entry) => (
          entry.name === member.member || entry.name.endsWith(`.${member.member}`)
        ));
        if (field) {
          return {
            decl: field,
            model: target.model ?? model,
            alternatives: [field],
            word: member.member,
            memberAccess: {
              ownerName: member.owner,
              member: member.member,
              operator: member.operator,
            },
          };
        }
      }
      const fallback = this.lookupByName(member.member, uri.toString(), line);
      if (fallback) {
        return {
          ...fallback,
          memberAccess: {
            ownerName: member.owner,
            member: member.member,
            operator: member.operator,
          },
        };
      }
    }
    const lineText = model.lines[line] ?? '';
    const word = options.word ?? findWordAtLine(lineText, character)?.word;
    if (!word) {
      return undefined;
    }
    const resolution = this.resolveNameInModel(model, word, uri.toString(), line);
    if (resolution) {
      return resolution;
    }
    return this.lookupByName(word, uri.toString(), line);
  }

  private findDeclAt(decls: CDecl[], line: number, character: number): CDecl | undefined {
    for (const decl of decls) {
      if (decl.line === line && character >= decl.nameStart && character <= decl.nameEnd) {
        return decl;
      }
      if (decl.members) {
        const nested = this.findDeclAt(decl.members, line, character);
        if (nested) {
          return nested;
        }
      }
    }
    return undefined;
  }

  resolveNameInModel(
    model: CFileModel,
    word: string,
    uri: string,
    line: number,
  ): CResolution | undefined {
    const local = model.decls
      .filter((decl) => decl.name === word)
      .sort((a, b) => scoreDecl(b, model, uri, line) - scoreDecl(a, model, uri, line))[0];
    if (!local) {
      return undefined;
    }
    return {
      decl: local,
      model,
      alternatives: this.alternativesFor(local, model),
      word,
    };
  }

  lookupByName(word: string, uri: string, line: number): CResolution | undefined {
    const candidates = this.store.declarations(word);
    if (!candidates || candidates.length === 0) {
      return undefined;
    }
    const scored = [...candidates].sort((a, b) => {
      const modelA = a.model;
      const modelB = b.model;
      return scoreDecl(b.decl, modelB, uri, line) - scoreDecl(a.decl, modelA, uri, line);
    });
    const best = scored[0];
    return {
      decl: best.decl,
      model: best.model,
      alternatives: this.alternativesFor(best.decl, best.model),
      word,
    };
  }

  private alternativesFor(decl: CDecl, model: CFileModel): CDecl[] {
    const candidates = this.store.declarations(decl.name);
    return candidates
      .filter((entry) => isSameKindFamily(entry.decl.kind, decl.kind))
      .map((entry) => entry.decl)
      .filter((entry, index, list) => list.findIndex((other) => declKey(other) === declKey(entry)) === index);
  }

  private resolveNameInModelOnly(model: CFileModel, word: string, uri: string, line: number): CDecl | undefined {
    return model.decls
      .filter((decl) => decl.name === word)
      .sort((a, b) => scoreDecl(b, model, uri, line) - scoreDecl(a, model, uri, line))[0];
  }

  /* ---------------------------------------------------------------- pairing */

  definitionOf(decl: CDecl, model: CFileModel): { decl: CDecl; model: CFileModel } {
    if (decl.isDefinition) {
      return { decl, model };
    }
    const fileScoped = /\bstatic\b/.test(decl.storage)
      && (decl.kind === 'function' || decl.kind === 'variable');
    const candidates = this.store.declarations(decl.name)
      .filter((entry) => isSameKindFamily(entry.decl.kind, decl.kind)
        && entry.decl.isDefinition
        && (!fileScoped || entry.decl.fileUri === decl.fileUri))
      .sort((a, b) => {
        const aSame = folderOf(a.decl.fileUri) === folderOf(model.uri) ? 1 : 0;
        const bSame = folderOf(b.decl.fileUri) === folderOf(model.uri) ? 1 : 0;
        if (aSame !== bSame) {
          return bSame - aSame;
        }
        const aHeader = isHeaderPath(a.decl.fileUri) ? 1 : 0;
        const bHeader = isHeaderPath(b.decl.fileUri) ? 1 : 0;
        if (aHeader !== bHeader) {
          return aHeader - bHeader;
        }
        return a.decl.fileUri.localeCompare(b.decl.fileUri);
      });
    return candidates[0] ?? { decl, model };
  }

  declarationOf(decl: CDecl, model: CFileModel): { decl: CDecl; model: CFileModel } | undefined {
    if (decl.kind === 'macro' || decl.kind === 'field' || decl.kind === 'enumMember') {
      return undefined;
    }
    const fileScoped = /\bstatic\b/.test(decl.storage)
      && (decl.kind === 'function' || decl.kind === 'variable');
    const candidates = this.store.declarations(decl.name)
      .filter((entry) => (
        isSameKindFamily(entry.decl.kind, decl.kind)
        && !entry.decl.isDefinition
        && declKey(entry.decl) !== declKey(decl)
        && (!fileScoped || entry.decl.fileUri === decl.fileUri)
      ))
      .sort((a, b) => {
        const headerScore = Number(isHeaderPath(b.decl.fileUri)) - Number(isHeaderPath(a.decl.fileUri));
        return headerScore !== 0
          ? headerScore
          : a.decl.fileUri.localeCompare(b.decl.fileUri);
      });
    if (candidates.length === 0) {
      return undefined;
    }
    return { decl: candidates[0].decl, model: candidates[0].model };
  }

  /* ------------------------------------------------------------------ types */

  /** A new `Alias variable` doesn't mention the underlying struct and isn't
   * present in its old instance tree. Check only names in the changed files. */
  typeAffectedBy(decl: CDecl, names: ReadonlySet<string>): boolean {
    const target = this.resolveTypeTarget(decl).decl ?? decl;
    if (names.has(target.name)) { return true; }
    const key = declKey(target);
    for (const name of names) {
      for (const entry of this.store.declarations(name)) {
        if (entry.decl.kind !== 'typedef') { continue; }
        const resolved = this.resolveTypeTarget(entry.decl).decl;
        if (resolved && declKey(resolved) === key) { return true; }
      }
    }
    return false;
  }

  resolveTypeTarget(decl: CDecl | undefined, visited = 0): CTypeTarget {
    if (!decl || visited > 8) {
      return { name: '', isPointer: false, aliasPointer: false };
    }
    if (decl.kind === 'struct' || decl.kind === 'union' || decl.kind === 'enum') {
      return {
        name: decl.name,
        decl,
        model: this.modelOfDecl(decl),
        isPointer: decl.isPointer,
        aliasPointer: false,
      };
    }
    const baseType = (decl.baseType ?? '').trim();
    if (!baseType) {
      return { name: '', isPointer: decl.isPointer, aliasPointer: false };
    }
    const candidates = this.store.declarations(stripTypePrefix(baseType));
    const target = candidates.find((entry) => (
      entry.decl.kind === 'typedef'
      || entry.decl.kind === 'struct'
      || entry.decl.kind === 'union'
      || entry.decl.kind === 'enum'
    ));
    if (!target) {
      return {
        name: baseType,
        isPointer: decl.isPointer,
        aliasPointer: false,
      };
    }
    if (target.decl.kind === 'typedef') {
      const inner = this.resolveTypeTarget(target.decl, visited + 1);
      return {
        name: inner.decl?.name ?? target.decl.name,
        decl: inner.decl ?? target.decl,
        model: inner.model ?? target.model,
        isPointer: decl.isPointer || target.decl.isPointer || inner.isPointer,
        aliasPointer: target.decl.isPointer || inner.aliasPointer,
      };
    }
    return {
      name: target.decl.name,
      decl: target.decl,
      model: target.model,
      isPointer: decl.isPointer || target.decl.isPointer,
      aliasPointer: false,
    };
  }

  modelOfUri(uri: string): CFileModel | undefined {
    return this.models.get(uri)?.model;
  }

  private modelOfDecl(decl: CDecl): CFileModel | undefined {
    return this.models.get(decl.fileUri)?.model;
  }

  membersOf(decl: CDecl): { members: CDecl[]; model?: CFileModel } {
    if (decl.kind === 'enum') {
      return { members: decl.members ?? [], model: this.modelOfDecl(decl) };
    }
    if (decl.kind === 'struct' || decl.kind === 'union') {
      return { members: decl.members ?? [], model: this.modelOfDecl(decl) };
    }
    if (decl.kind === 'typedef' || decl.kind === 'variable' || decl.kind === 'field') {
      const target = this.resolveTypeTarget(decl);
      if (target.decl) {
        return {
          members: target.decl.members ?? [],
          model: target.model ?? this.modelOfDecl(target.decl),
        };
      }
    }
    return { members: [] };
  }

  instancesOf(decl: CDecl): CInstanceEntry[] {
    const typedefTarget = decl.kind === 'typedef' ? this.resolveTypeTarget(decl) : undefined;
    const targetKey = typedefTarget?.decl
      ? declKey(typedefTarget.decl)
      : declKey(decl);
    const result: CInstanceEntry[] = [];
    for (const { model } of this.models.values()) {
      for (const entry of model.decls) {
        if (entry.kind === 'variable') {
          const target = this.resolveTypeTarget(entry);
          if (target.decl && declKey(target.decl) === targetKey) {
            result.push({
              decl: entry,
              model,
              isPointer: entry.isPointer || target.isPointer,
              isField: false,
            });
          }
        }
        if (entry.members) {
          for (const member of entry.members) {
            if (member.kind !== 'field') {
              continue;
            }
            const target = this.resolveTypeTarget(member);
            if (target.decl && declKey(target.decl) === targetKey) {
              result.push({
                decl: member,
                model,
                isPointer: member.isPointer || target.isPointer,
                isField: true,
              });
            }
          }
        }
      }
    }
    return result.sort((a, b) => a.decl.name.localeCompare(b.decl.name));
  }

  aliasesOf(decl: CDecl): Array<{ decl: CDecl; model: CFileModel }> {
    const targetKey = declKey(decl);
    const result: Array<{ decl: CDecl; model: CFileModel }> = [];
    for (const { model } of this.models.values()) {
      for (const entry of model.decls) {
        if (entry.kind !== 'typedef') {
          continue;
        }
        const target = this.resolveTypeTarget(entry);
        if (target.decl && declKey(target.decl) === targetKey) {
          result.push({ decl: entry, model });
        }
      }
    }
    return result.sort((a, b) => a.decl.name.localeCompare(b.decl.name));
  }

  /* ------------------------------------------------------------- references */

  referencesOf(decl: CDecl, limit = Infinity, mode: 'references' | 'callers' = 'references',
    excluded?: ReadonlySet<string>): CReferenceEntry[] {
    if (limit <= 0) { return []; }
    const result: CReferenceEntry[] = [];
    // `static` functions and variables are file scoped in C: references of a
    // same-named static symbol in another translation unit are unrelated.
    const fileScoped = /\bstatic\b/.test(decl.storage)
      && (decl.kind === 'function' || decl.kind === 'variable');
    for (const [model, words] of this.store.occurrencesFor(decl.name)) {
      if (fileScoped && model.uri !== decl.fileUri) { continue; }
      const sameNameDecls = this.models.get(model.uri)?.declarations.get(decl.name);
      for (const word of words) {
        const declaration = sameNameDecls?.find(entry => entry.line === word.line
          && isSameKindFamily(entry.kind, decl.kind)
          && word.character >= entry.nameStart && word.character <= entry.nameEnd);
        // Declarations have a separate view and must not consume the sites budget.
        if (declaration) { continue; }
        const lineText = model.lines[word.line] ?? '';
        if (decl.kind === 'variable' || decl.kind === 'field') {
          const member = /(?:\.|->)\s*$/.test(lineText.slice(0, word.character));
          if (member !== (decl.kind === 'field')) { continue; }
        }
        const role = model.isAssembly
          ? asmRole(model, word.line, word.character)
          : classifyCUse(lineText, word.character, word.endCharacter, decl.kind, Boolean(decl.isFunctionLikeMacro));
        if (role === 'declaration' || (mode === 'callers' && role !== 'call')) { continue; }
        const owner = this.ownerOf(model, word.line);
        if (excluded?.has(owner?.decl.name ?? '全局')) { continue; }
        result.push({
          location: wordLocation(model, word),
          role,
          lineText,
          owner: owner?.decl,
          ownerModel: owner?.model,
          ownerName: owner?.decl.name ?? '',
        });
        if (result.length >= limit) { return result; }
      }
    }
    return result;
  }

  declarationsOf(decl: CDecl): CDeclarationEntry[] {
    const fileScoped = /\bstatic\b/.test(decl.storage)
      && (decl.kind === 'function' || decl.kind === 'variable');
    const entries = this.store.declarations(decl.name)
      .filter((entry) => isSameKindFamily(entry.decl.kind, decl.kind)
        && (!fileScoped || entry.decl.fileUri === decl.fileUri))
      .map((entry) => ({
        decl: entry.decl,
        model: entry.model,
        role: entry.decl.isDefinition ? 'definition' as const : 'declaration' as const,
      }));
    return entries.sort((a, b) => (
      a.decl.fileUri.localeCompare(b.decl.fileUri) || a.decl.line - b.decl.line
    ));
  }

  calleesOf(decl: CDecl): Array<{ decl: CDecl; model: CFileModel; count: number }> {
    const model = this.modelOfDecl(decl);
    if (!model) {
      return [];
    }
    const ownerRange = decl.kind === 'label'
      ? model.owners.find((entry) => entry.name === decl.name && entry.kind === 'label')
      : undefined;
    const startLine = decl.bodyStartLine ?? ownerRange?.startLine ?? decl.line;
    const endLine = decl.bodyEndLine ?? ownerRange?.endLine ?? decl.endLine;
    const groups = new Map<string, { decl: CDecl; model: CFileModel; count: number }>();
    const calls = model.isAssembly
      ? model.asmRefs.filter((entry) => entry.kind === 'call')
      : model.calls;
    for (const call of calls) {
      if (call.line < startLine || call.line > endLine) {
        continue;
      }
      if (call.line === decl.line
        && call.character >= decl.nameStart
        && call.character <= decl.nameEnd) {
        continue;
      }
      const local = this.resolveNameInModelOnly(model, call.name, model.uri, call.line);
      const target = local && ['function', 'prototype', 'macro', 'label'].includes(local.kind)
        ? { decl: local, model }
        : this.lookupByName(call.name, model.uri, call.line);
      if (!target) {
        continue;
      }
      if (!['function', 'prototype', 'macro', 'label'].includes(target.decl.kind)) {
        continue;
      }
      const definition = this.definitionOf(target.decl, target.model);
      const key = declKey(definition.decl);
      const existing = groups.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        groups.set(key, { decl: definition.decl, model: definition.model, count: 1 });
      }
    }
    return [...groups.values()].sort((a, b) => a.decl.name.localeCompare(b.decl.name));
  }

  memberUsesOf(decl: CDecl, limit: number): { items: CMemberUseEntry[]; truncated: boolean } {
    const groups = new Map<string, CMemberUseEntry>();
    let collected = 0;
    files: for (const [model] of this.store.occurrencesFor(decl.name)) {
      for (const access of model.memberAccesses) {
        if (access.owner !== decl.name) {
          continue;
        }
        const localOwner = this.resolveNameInModelOnly(model, access.owner, model.uri, access.line);
        const resolvedOwner = localOwner
          ? { decl: localOwner, model }
          : this.lookupByName(access.owner, model.uri, access.line);
        const ownerKey = resolvedOwner
          ? declKey(this.definitionOf(resolvedOwner.decl, resolvedOwner.model).decl)
          : '';
        if (ownerKey && ownerKey !== declKey(decl)) {
          continue;
        }
        if (++collected > limit) { break files; }
        const lineText = model.lines[access.line] ?? '';
        const role = classifyMemberUse(lineText, access.memberEnd);
        const key = `${access.member}:${access.operator}`;
        let group = groups.get(key);
        if (!group) {
          const target = this.resolveTypeTarget(decl);
          const field = target.decl?.members?.find((entry) => (
            entry.name === access.member || entry.name.endsWith(`.${access.member}`)
          ));
          group = {
            member: access.member,
            operator: access.operator,
            field,
            sites: [],
          };
          groups.set(key, group);
        }
        group.sites.push({
          location: {
            uri: model.uri,
            startLine: access.line,
            startCharacter: access.memberStart,
            endLine: access.line,
            endCharacter: access.memberEnd,
          },
          role,
        });
      }
    }
    const items = [...groups.values()].sort((a, b) => a.member.localeCompare(b.member));
    return { items, truncated: collected > limit };
  }

  /* ---------------------------------------------------------------- helpers */

  private ownerAt(model: CFileModel, line: number): { name: string; kind: CKind } | undefined {
    const range = model.owners
      .filter((entry) => line >= entry.startLine && line <= entry.endLine)
      .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
    return range ? { name: range.name, kind: range.kind } : undefined;
  }

  private ownerOf(
    model: CFileModel,
    line: number,
  ): { decl: CDecl; model: CFileModel } | undefined {
    const owner = this.ownerAt(model, line);
    if (!owner) {
      return undefined;
    }
    const decl = model.decls.find((entry) => entry.name === owner.name && entry.kind === owner.kind);
    if (decl) {
      return { decl, model };
    }
    // Synthesize an owner so references inside it can still be grouped.
    const range = model.owners.find((entry) => entry.name === owner.name && entry.kind === owner.kind);
    return {
      decl: {
        name: owner.name,
        kind: owner.kind,
        fileUri: model.uri,
        line: range?.startLine ?? line,
        nameStart: 0,
        nameEnd: owner.name.length,
        endLine: range?.endLine ?? line,
        endCharacter: 0,
        typeText: '',
        signature: owner.name,
        storage: '',
        isPointer: false,
        pointerLevel: 0,
        isArray: false,
        isConst: false,
        isDefinition: true,
      },
      model,
    };
  }

  stats(): { files: number; declarations: number } {
    let declarations = 0;
    for (const { model } of this.models.values()) {
      declarations += model.decls.length;
    }
    return { files: this.models.size, declarations };
  }
}

function stripTypePrefix(type: string): string {
  return type
    .replace(/^(?:struct|union|enum)\s+/, '')
    .replace(/\s*\*+$/, '')
    .replace(/\b(?:const|volatile|restrict)\b/g, '')
    .trim();
}

function wordLocation(model: CFileModel, word: CWord): SourceLocation {
  return {
    uri: model.uri,
    startLine: word.line,
    startCharacter: word.character,
    endLine: word.line,
    endCharacter: word.endCharacter,
  };
}

function asmRole(model: CFileModel, line: number, character: number): CUseRole {
  const ref = model.asmRefs.find((entry) => (
    entry.line === line
    && character >= entry.character
    && character <= entry.endCharacter
  ));
  if (!ref) {
    return 'reference';
  }
  return ref.kind === 'call' ? 'call' : 'reference';
}

function classifyMemberUse(lineText: string, memberEnd: number): 'read' | 'write' {
  const after = lineText.slice(memberEnd);
  return /^\s*(?:\[[^\]]*\]\s*)*(?:\+\+|--|[+\-*/%&|^]?=(?!=))/.test(after) ? 'write' : 'read';
}

function scoreDecl(
  decl: CDecl,
  model: CFileModel,
  fromUri: string,
  fromLine: number,
): number {
  let score = 0;
  if (decl.fileUri === fromUri) {
    score += 80;
  } else if (folderOf(decl.fileUri) === folderOf(fromUri)) {
    score += 8;
  }
  if (decl.isDefinition) {
    score += 40;
  } else {
    score += 6;
  }
  switch (decl.kind) {
    case 'function':
      score += 14;
      break;
    case 'macro':
      score += 12;
      break;
    case 'struct':
    case 'union':
    case 'enum':
      score += 10;
      break;
    case 'typedef':
      score += 8;
      break;
    case 'variable':
      score += 6;
      break;
    case 'field':
      score -= 4;
      break;
    case 'prototype':
      score += 2;
      break;
    case 'label':
      score += 10;
      break;
    default:
      break;
  }
  if (isHeaderPath(decl.fileUri)) {
    score += decl.kind === 'macro' || decl.kind === 'typedef' || decl.kind === 'struct'
      || decl.kind === 'union' || decl.kind === 'enum' ? 6 : -6;
  }
  if (model.uri === fromUri) {
    const distance = Math.min(Math.abs(decl.line - fromLine), 200);
    score += Math.max(0, 20 - distance / 10);
  }
  if (decl.name.startsWith('anon@')) {
    score -= 40;
  }
  return score;
}
