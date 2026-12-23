import * as vscode from 'vscode';
import type {
  Arrangement,
  ContextMatchView,
  ContextView,
  ContextViewKind,
  NodeAction,
  Pane,
  PaneLayout,
  PanelState,
  RelationMode,
  RelationNodeView,
  RelationTabView,
  RelationView,
  SourceLocation,
  TrackingMode,
  WebviewMessage,
} from './protocol';
import type {
  ContextFocus,
  ContextHistoryEntry,
  HostContext,
  HostNode,
  HostRelationTree,
  HostSymbol,
  RelationHistoryEntry,
  WorkspaceAnalyzerConfig,
} from './internal';
import {
  availableModesFor,
  defaultModeFor,
  RelationBuilder,
} from './relationBuilder';
import {
  AnalysisCancelledError,
  NoDefinitionError,
  NoSymbolError,
  readConfig,
  SymbolService,
} from './symbolService';
import { getWebviewHtml } from './webview';
import { FloatingViews } from './floatingViews';
import { fileNameFromUri } from './core';
import { ProjectIndex } from './projectIndex';
import { isFontOrXml } from './indexExclude';
import { changes, type IndexChanges } from './indexShard';

const VIEW_ID = 'sourceInsight.contextRelation';
const PANE_STATE_KEY = 'sourceInsight.openPanes';
const MAX_DEPTH = 6;
const WORD_PATTERN = /[\p{L}_$][\p{L}\p{N}_$]*/u;

interface ContextPaneState {
  context: HostContext;
  symbol: HostSymbol;
  view: ContextViewKind;
  matches: ContextMatchView[];
  matchSymbols: HostSymbol[];
  activeMatch: number;
  focus?: ContextFocus;
  dirty?: boolean;
  refreshing?: boolean;
}

class RelationTabState {
  layout: RelationView['layout'] = 'horizontal';
  root?: HostSymbol;
  tree?: HostRelationTree;
  locked = false;
  dirty = false;
  refreshToken?: symbol;
  history: RelationHistoryEntry[] = [];
  historyIndex = -1;
  preview?: ContextPaneState;

  constructor(
    readonly id: string,
    public depth: number,
    public mode: RelationMode = 'references',
  ) {}
}

export class SourceInsightController implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  private readonly windows: FloatingViews;
  private readonly panes: PanelState['panes'];
  private get viewVisible(): boolean {
    return (this.panes.context || this.panes.relation) && Boolean(this.view?.visible || this.windows.visible);
  }
  private pendingFocus: 'context' | 'relation' | undefined;
  private debounceTimer: NodeJS.Timeout | undefined;
  private refreshTimer?: NodeJS.Timeout;
  private analysisRevision = 0;
  private lastAnalysisKey = '';
  private analyzing?: { key: string; revision: number };
  private nextTreeId = 0;
  private readonly treeViews = new WeakMap<HostRelationTree,
    Pick<RelationView, 'treeId' | 'root' | 'declaration' | 'left' | 'right'>>();
  private lastEditor: vscode.TextEditor | undefined;
  private hoverTarget?: { document: vscode.TextDocument; version: number; selection: vscode.Selection };
  private suppressFollowUntil = 0;

  private followCursor: boolean;
  private autoReveal: boolean;
  private trackingMode: TrackingMode;
  private contextLocked = false;
  private contextState: ContextPaneState | undefined;
  private tab: RelationTabState;
  private readonly relationTabs: RelationTabState[];
  private arrangement: Arrangement = 'single';
  private maximized = false;
  private nextTabNumber = 2;
  private contextHistory: ContextHistoryEntry[] = [];
  private contextHistoryIndex = -1;

  private state: PanelState;
  private readonly projectIndex: ProjectIndex;
  private readonly service: SymbolService;
  private readonly builder: RelationBuilder;
  private readonly log: vscode.OutputChannel;
  private readonly statusContext: vscode.StatusBarItem;
  private readonly statusRelation: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    const configuration = vscode.workspace.getConfiguration('sourceInsight');
    const saved = context.workspaceState.get<PanelState['panes']>(PANE_STATE_KEY);
    this.panes = { context: saved?.context !== false, relation: saved?.relation !== false };
    this.followCursor = configuration.get<boolean>('followCursor') ?? true;
    this.autoReveal = configuration.get<boolean>('autoReveal') ?? false;
    this.trackingMode = readTrackingMode(configuration.get<string>('trackingMode'));
    this.tab = new RelationTabState('relation-1', clampDepth(configuration.get<number>('defaultDepth') ?? 1));
    this.relationTabs = [this.tab];
    this.lastEditor = vscode.window.activeTextEditor;

    this.log = vscode.window.createOutputChannel('Source Insight');
    this.projectIndex = new ProjectIndex(
      (message) => this.log.appendLine(`[${new Date().toISOString()}] ${message}`),
      context.storageUri?.scheme === 'file'
        ? vscode.Uri.joinPath(context.storageUri, `c-index-v1-${context.extension.packageJSON.version}`).fsPath
        : undefined,
    );
    this.service = new SymbolService(
      (message) => this.log.appendLine(`[${new Date().toISOString()}] ${message}`),
      readConfig,
      this.projectIndex,
    );
    this.builder = new RelationBuilder(this.service, readConfig);
    this.state = this.emptyState();
    this.windows = new FloatingViews(
      context.extensionUri,
      message => this.receiveMessage(message),
      () => this.postState(),
      () => this.openPanel(undefined, false),
    );

    this.statusContext = vscode.window.createStatusBarItem(
      'sourceInsight.context',
      vscode.StatusBarAlignment.Right,
      100,
    );
    this.statusContext.name = 'Source Insight Context';
    this.statusContext.command = 'sourceInsight.focusContext';
    this.statusContext.tooltip = 'Source Insight Context 窗口';
    this.statusContext.text = '$(symbol-method) Source Insight';
    this.statusContext.show();

    this.statusRelation = vscode.window.createStatusBarItem(
      'sourceInsight.relation',
      vscode.StatusBarAlignment.Right,
      99,
    );
    this.statusRelation.name = 'Source Insight Relation';
    this.statusRelation.command = 'sourceInsight.focusRelation';
    this.statusRelation.tooltip = 'Source Insight Relation 窗口';
    this.statusRelation.text = '$(references) Relation';
    this.statusRelation.show();

    this.disposables.push(
      this.windows,
      this.statusContext,
      this.statusRelation,
      this.log,
      this.projectIndex,
      this.projectIndex.onProgress(status => {
        const message = { type: 'indexStatus', status } as const;
        this.windows.broadcast(message);
        if (this.view?.visible && this.webviewReady) { void this.view.webview.postMessage(message); }
      }),
      this.projectIndex.onUpdated(delta => this.invalidateViews(delta)),
      // Remember a deliberate editor hover without displaying a second tooltip or moving the caret.
      vscode.languages.registerHoverProvider('*', {
        provideHover: (document, position) => {
          if (this.viewVisible && this.relationTabs.some(tab => tab.locked) &&
              this.isSupportedDocument(document) && document.getWordRangeAtPosition(position, WORD_PATTERN) &&
              vscode.window.visibleTextEditors.some(editor => editor.document === document)) {
            this.hoverTarget = { document, version: document.version, selection: new vscode.Selection(position, position) };
          }
          return undefined;
        },
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor && this.isSupportedDocument(editor.document)) {
          if (editor !== this.lastEditor) { this.hoverTarget = undefined; }
          this.lastEditor = editor;
          this.onEditorMoved();
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor === vscode.window.activeTextEditor && this.isSupportedDocument(event.textEditor.document)) {
          this.hoverTarget = undefined;
          this.lastEditor = event.textEditor;
          this.onEditorMoved();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (!event.affectsConfiguration('sourceInsight')) {
          return;
        }
        this.lastAnalysisKey = '';
        if (event.affectsConfiguration('sourceInsight.indexExclude')) {
          // An active index invalidates the graphs once its rescan completes.
          if (this.projectIndex.isReady()) { this.service.clearCaches(); }
          else { this.invalidateViews(); }
        } else if (['maxReferences', 'maxRelationNodes', 'excludeMacros', 'excludedSymbols',
          'expandDuplicateBranches', 'sortReferencesByFile'].some(key => event.affectsConfiguration(`sourceInsight.${key}`))) {
          this.invalidateViews();
        }
        const configuration = vscode.workspace.getConfiguration('sourceInsight');
        this.followCursor = configuration.get<boolean>('followCursor') ?? true;
        this.autoReveal = configuration.get<boolean>('autoReveal') ?? false;
        this.trackingMode = readTrackingMode(configuration.get<string>('trackingMode'));
        this.state.followCursor = this.followCursor;
        this.state.trackingMode = this.trackingMode;
        this.state.autoReveal = this.autoReveal;
        this.postState();
        if (this.viewVisible && this.followCursor && this.trackingMode !== 'off') {
          this.scheduleAnalysis(false);
        }
      }),
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (!this.isSupportedDocument(document)) {
          return;
        }
        // A supported extension doesn't guarantee a shard: the file can be
        // oversized, excluded, unreadable or handled only by a language server.
        const key = document.uri.toString();
        if (!this.projectIndex.isSupportedDocument(document) || !this.projectIndex.modelOfUri(key)) {
          const delta = changes();
          delta.files.add(key);
          this.invalidateViews(delta);
        }
        if (this.activeEditor()?.document === document && this.viewVisible && this.followCursor && this.trackingMode !== 'off') {
          this.scheduleAnalysis(false, 120);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        this.service.releaseDocument(document);
        if (this.hoverTarget?.document === document) { this.hoverTarget = undefined; }
        if (this.lastEditor?.document === document) {
          this.lastEditor = undefined;
          this.lastAnalysisKey = '';
        }
      }),
    );
  }

  async resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    this.view = webviewView;
    this.webviewReady = false;

    webviewView.webview.options = {
      enableScripts: true,
      enableForms: false,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    webviewView.webview.html = getWebviewHtml(webviewView.webview, this.context.extensionUri);

    this.disposables.push(
      webviewView.webview.onDidReceiveMessage((message: WebviewMessage) => this.receiveMessage(message)),
      webviewView.onDidChangeVisibility(() => {
        if (!webviewView.visible) {
          this.windows.resetState(webviewView.webview);
          return;
        }
        this.postState();
        this.flushPendingFocus();
        if (this.followCursor && this.trackingMode !== 'off') {
          this.scheduleAnalysis(false);
        }
      }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.webviewReady = false;
        }
      }),
    );

    if (this.followCursor && this.trackingMode !== 'off') {
      this.scheduleAnalysis(false);
    }
  }

  private receiveMessage(message: WebviewMessage): void {
    void this.onWebviewMessage(message).catch((error: unknown) => {
      if (error instanceof AnalysisCancelledError) { return; }
      const text = error instanceof Error ? error.message : String(error);
      this.log.appendLine(`Webview action failed: ${text}`);
      this.showTransientError(`操作失败：${text}`);
    });
  }

  setPaneVisible(pane: Pane, visible: boolean): void {
    if (pane !== 'context' && pane !== 'relation') { return; }
    const restore = this.maximized && ((pane === 'context' && visible) || (pane === 'relation' && !visible));
    if (this.panes[pane] === visible && !restore) { return; }
    if (restore) { this.maximized = false; }
    this.panes[pane] = visible;
    void this.context.workspaceState.update(PANE_STATE_KEY, { ...this.panes });
    if (!visible) {
      this.windows.closePane(pane);
      if (this.pendingFocus === pane) { this.pendingFocus = undefined; }
      if (pane === 'relation') { this.hoverTarget = undefined; }
    }
    this.updatePanels();
    if (visible && this.viewVisible) { void this.runAnalysis(true, 'missing'); }
  }

  private restoreIfClosed(): void {
    if (this.panes.context || this.panes.relation) { return; }
    this.panes.context = this.panes.relation = true;
    void this.context.workspaceState.update(PANE_STATE_KEY, { ...this.panes });
    this.updatePanels();
  }

  async detach(pane: PaneLayout): Promise<void> {
    if (pane !== 'both') {
      this.setPaneVisible(pane, true);
    } else {
      this.restoreIfClosed();
    }
    this.lastEditor = this.activeEditor();
    await this.windows.open(pane);
    if (!this.state.loading) { await this.runAnalysis(true, 'missing'); }
  }

  async dock(): Promise<void> {
    await this.windows.dock();
  }

  async openPanel(pane?: 'context' | 'relation', analyze = true): Promise<void> {
    if (analyze) { this.restoreIfClosed(); }
    this.pendingFocus = pane;
    try {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
    } catch {
      try {
        await vscode.commands.executeCommand('workbench.view.extension.sourceInsight');
      } catch {
        // The user can still open the panel from the Panel view menu.
      }
    }
    this.flushPendingFocus();
    if (analyze) {
      this.scheduleAnalysis(true);
    }
  }

  async refresh(analyze = true): Promise<void> {
    if (!this.view && !this.windows.visible) {
      await this.openPanel(undefined, analyze);
      return;
    }
    if (!this.viewVisible) {
      try {
        await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      } catch {
        // Ignore focus failures.
      }
    }
    if (analyze) {
      if (this.panes.relation && this.tab.locked && this.tab.tree) {
        await this.refreshRelation(this.tab, true);
        return;
      }
      this.service.clearCaches();
      this.scheduleAnalysis(true);
    }
  }

  async startBackgroundIndex(): Promise<void> {
    const configuration = vscode.workspace.getConfiguration('sourceInsight');
    if (configuration.get<boolean>('indexOnStartup') === false) {
      return;
    }
    setTimeout(() => {
      void this.projectIndex.ensureIndexed().catch((error: unknown) => {
        this.log.appendLine(`Background index failed: ${String(error)}`);
      });
    }, 1500);
  }

  async rebuildIndex(): Promise<void> {
    if (!this.viewVisible) { await this.openPanel(undefined, false); }
    const started = Date.now();
    try {
      await this.projectIndex.rebuild();
    } catch (error) {
      void vscode.window.showErrorMessage(`Source Insight: C 索引重建失败：${String(error)}`);
      return;
    }
    const index = this.projectIndex.indexStatus;
    const summary = index.phase === 'disabled' ? '工程索引已关闭'
      : index.phase === 'empty' ? '工作区未找到可索引的源码'
      : `C 索引 ${index.current}/${index.total} 个文件（${index.percent}%），跳过 ${index.skipped}，失败 ${index.failed}`;
    vscode.window.setStatusBarMessage(`Source Insight: ${summary}（${Date.now() - started}ms）`, 5000);
    if (!this.tab.tree && this.viewVisible && this.followCursor && this.trackingMode !== 'off') {
      this.scheduleAnalysis(true);
    }
  }

  private affected(tree: HostRelationTree, delta: IndexChanges): boolean {
    // Provider-backed graphs don't expose a complete dependency set.
    const root = tree.root.symbol?.indexDecl;
    if (!root) { return true; }
    if ((tree.mode === 'instances' || tree.mode === 'derived') &&
        this.projectIndex.typeAffectedBy(root, delta.names)) { return true; }
    for (const node of tree.nodeMap.values()) {
      const symbol = node.symbol;
      const decl = symbol?.indexDecl;
      if (delta.files.has(node.openLocation.uri) || delta.names.has(node.name)
        || node.sites.some(site => delta.files.has(site.location.uri))
        || (symbol && (delta.files.has(symbol.definition.uri) || delta.names.has(symbol.name)))
        || (symbol?.declaration && delta.files.has(symbol.declaration.uri))
        || (decl && delta.names.has(decl.name))
        || (decl?.baseType && delta.names.has(decl.baseType))) { return true; }
      // A previously unresolved call can acquire a definition in a new file.
      if (decl && (tree.mode === 'both' || tree.mode === 'callees')) {
        const model = this.projectIndex.modelOfUri(decl.fileUri);
        const calls = model?.isAssembly ? model.asmRefs : model?.calls;
        if (calls?.some(call => call.line >= decl.line && call.line <= decl.endLine && delta.names.has(call.name))) {
          return true;
        }
      }
    }
    return false;
  }

  private invalidateViews(delta?: IndexChanges): void {
    this.service.clearCaches();
    // The caller under the caret can be unchanged while a definition, type
    // or declaration in a different file moves. Preserve each tab's preview.
    const previews = new Set([this.contextState, ...this.relationTabs.map(tab => tab.preview)]);
    for (const preview of previews) {
      if (!preview) { continue; }
      const { context, symbol } = preview;
      if (!delta || delta.files.has(context.fileUri) || delta.files.has(symbol.definition.uri)
          || (symbol.declaration && delta.files.has(symbol.declaration.uri))
          || (context.typeSymbol && delta.files.has(context.typeSymbol.definition.uri))) {
        preview.dirty = true;
        if (preview === this.contextState) { this.lastAnalysisKey = ''; }
      }
    }
    for (const tab of this.relationTabs) {
      if (tab.tree && !tab.locked && (!delta || this.affected(tab.tree, delta))) { tab.dirty = true; }
    }
    this.scheduleRefresh();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer || !this.viewVisible) { return; }
    const contextPending = () => this.panes.context && !this.contextLocked && !this.state.loading
      && this.contextState?.dirty && !this.contextState.refreshing;
    const pending = (tab: RelationTabState) => this.panes.relation && tab.dirty && !tab.locked && !tab.refreshToken
      && (tab === this.tab || (this.arrangement !== 'single' && !this.maximized));
    if (!contextPending() && !this.relationTabs.some(pending)) { return; }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.viewVisible) { return; }
      if (this.contextState && contextPending()) { void this.refreshContext(this.contextState); }
      for (const tab of this.relationTabs.filter(pending)) {
        void this.refreshRelation(tab, false);
      }
    }, 250);
  }

  /** Refresh the displayed target in place; do not follow a different editor,
   * replace the active graph, or add a history entry during an index update. */
  private async refreshContext(preview: ContextPaneState): Promise<void> {
    preview.dirty = false;
    preview.refreshing = true;
    const stale = () => this.contextState !== preview || this.contextLocked || Boolean(preview.dirty)
      || !this.relationTabs.length;
    try {
      const symbols = preview.matchSymbols.map(symbol => this.service.refreshRoot(symbol));
      const symbol = symbols[preview.activeMatch] ?? this.service.refreshRoot(preview.symbol);
      const matches = preview.matches.map((match, index) => {
        const current = symbols[index];
        return current ? { ...match, label: current.name, kindLabel: current.kindLabel, detail: current.detail } : match;
      });
      const context = await this.service.getContext(symbol, preview.view, symbols, matches,
        preview.activeMatch, stale, preview.focus);
      if (stale()) { return; }
      Object.assign(preview, { context, symbol, matches, matchSymbols: symbols, view: context.activeView });
      if (this.contextHistoryIndex >= 0) {
        this.contextHistory[this.contextHistoryIndex] = { symbol, view: context.activeView };
      }
      this.updatePanels();
    } catch (error) {
      if (!stale() && !(error instanceof AnalysisCancelledError)) {
        this.log.appendLine(`Context refresh failed: ${String(error)}`);
      }
    } finally {
      preview.refreshing = false;
      if (this.contextState !== preview || this.contextLocked) { preview.dirty = true; }
      if (this.relationTabs.length) { this.scheduleRefresh(); }
    }
  }

  private async lockedRefreshRoot(previous: HostSymbol, stale: () => boolean): Promise<HostSymbol> {
    const hover = this.hoverTarget;
    const target = hover && hover.version === hover.document.version &&
      vscode.window.visibleTextEditors.some(editor => editor.document === hover.document)
      ? hover : this.activeEditor();
    if (target && !target.document.isClosed && this.isSupportedDocument(target.document)) {
      try {
        const { symbol } = await this.service.resolveEditorSymbol(target, 'symbol', false, stale);
        if (!stale()) {
          await this.service.findDeclarationFromReferences(symbol, stale);
        }
        return symbol;
      } catch (error) {
        if (!(error instanceof NoSymbolError || error instanceof NoDefinitionError)) { throw error; }
        if (!stale()) { this.showTransientError(`${error.message} 已改为刷新原符号 ${previous.name}。`); }
      }
    }
    // Whitespace, keywords or an unavailable editor still allow refreshing the pinned graph.
    return this.service.refreshRoot(previous);
  }

  // Unlike cursor analysis, refreshing a graph must survive a change of active tab.
  private async refreshRelation(tab: RelationTabState, manual: boolean): Promise<void> {
    if (!tab.root || !tab.tree || (!manual && tab.locked)) { return; }
    if (manual) { this.service.clearCaches(); }
    const start = performance.now();
    const token = Symbol();
    const previous = tab.tree;
    const stale = () => tab.refreshToken !== token || !this.relationTabs.includes(tab)
      || tab.tree !== previous || (!manual && tab.locked);
    tab.refreshToken = token;
    tab.dirty = false;
    if (manual) { this.updatePanels(); }
    try {
      const root = manual && tab.locked
        ? await this.lockedRefreshRoot(tab.root, stale)
        : this.service.refreshRoot(tab.root);
      if (stale()) { return; }
      const changed = root.key !== tab.root.key;
      const mode = changed && !availableModesFor(root).some(entry => entry.value === tab.mode)
        ? defaultModeFor(root) : tab.mode;
      const tree = await this.builder.build(root, mode, tab.depth, stale);
      if (stale()) { return; }
      tab.root = root;
      tab.tree = tree;
      tab.mode = mode;
      this.timing(`relation ${tab.id} ${manual ? 'manual' : 'auto'} nodes=${tree.totalNodes}`, performance.now() - start);
      if (changed && manual && tab.locked) { this.pushRelationHistory(tab); }
      if (tab === this.tab) { this.updateStatusBar(); }
    } catch (error) {
      if (!stale() && !(error instanceof AnalysisCancelledError)) {
        const message = `刷新 ${tab.root.name} 失败：${String(error)}`;
        this.log.appendLine(message);
        if (manual) { this.showTransientError(message); }
      }
    } finally {
      if (tab.refreshToken === token && this.relationTabs.includes(tab)) {
        tab.refreshToken = undefined;
        this.updatePanels();
      }
    }
  }

  async cycleLayout(): Promise<void> {
    this.tab.layout = this.tab.layout === 'horizontal' ? 'vertical'
      : this.tab.layout === 'vertical' ? 'outline' : 'horizontal';
    this.updatePanels();
  }

  private updatePanels(): void {
    Object.assign(this.state, this.panelStateFields());
    this.postState();
  }

  arrange(arrangement: Arrangement): void {
    if (!['single', 'columns', 'rows'].includes(arrangement)) { return; }
    this.arrangement = arrangement;
    this.maximized = false;
    this.updatePanels();
  }

  async toggleMaximize(tabId = this.tab.id): Promise<void> {
    if (!this.relationTabs.some(tab => tab.id === tabId)) { return; }
    this.maximized = !this.maximized || this.tab.id !== tabId;
    if (this.tab.id !== tabId) {
      await this.selectRelationTab(tabId);
    } else {
      this.updatePanels();
    }
  }

  async copyRelationTree(): Promise<void> {
    if (!this.tab.tree) {
      return;
    }
    const lines: string[] = [this.tab.tree.root.name];
    if (this.tab.tree.declaration) {
      lines.push(`  声明  ${this.tab.tree.declaration.name}`);
    }
    const walk = (nodes: HostNode[], depth: number, arrow: string): void => {
      for (const node of nodes) {
        const counts = node.count > 1 ? ` ×${node.count}` : '';
        lines.push(`${'  '.repeat(depth + 1)}${arrow} ${node.name}${counts}`);
        walk(node.children, depth + 1, arrow);
      }
    };
    walk(this.tab.tree.left, 0, '←');
    walk(this.tab.tree.right, 0, '→');
    await vscode.env.clipboard.writeText(lines.join('\n'));
    vscode.window.setStatusBarMessage('Source Insight: 关系树已复制为文本', 2200);
  }

  async focusPane(pane: 'context' | 'relation'): Promise<void> {
    if (!this.view && !this.windows.visible) {
      this.setPaneVisible(pane === 'context' ? 'relation' : 'context', false);
    }
    this.setPaneVisible(pane, true);
    if (this.windows.send(pane, { type: 'focusPane', pane }, true)) { return; }
    this.pendingFocus = pane;
    if (!this.view) {
      await this.openPanel(pane, false);
    } else {
      try {
        await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      } catch {
        // Ignore focus failures.
      }
      this.flushPendingFocus();
    }
    if (!this.state.loading) { await this.runAnalysis(true, 'missing'); }
  }

  async toggleFollow(): Promise<void> {
    const configuration = vscode.workspace.getConfiguration('sourceInsight');
    const next = !this.followCursor;
    await configuration.update('followCursor', next, vscode.ConfigurationTarget.Global);
    this.followCursor = next;
    this.state.followCursor = next;
    this.postState();
    this.updateStatusBar();
    vscode.window.setStatusBarMessage(
      next ? 'Source Insight: 已开启光标跟随' : 'Source Insight: 已暂停光标跟随',
      2500,
    );
    if (next && this.viewVisible) {
      this.scheduleAnalysis(false);
    }
  }

  async toggleLock(pane: 'context' | 'relation', tabId = this.tab.id): Promise<void> {
    const target = this.relationTabs.find(tab => tab.id === tabId);
    if (!target) { return; }
    if (pane === 'context') {
      if (!this.contextLocked) { this.tab.preview = this.contextState; }
      this.contextLocked = !this.contextLocked;
    } else {
      target.locked = !target.locked;
      if (!this.relationTabs.some(tab => tab.locked)) { this.hoverTarget = undefined; }
      target.refreshToken = undefined;
      target.dirty = !target.locked && Boolean(target.tree);
      if (target !== this.tab) {
        this.updatePanels();
        return;
      }
    }
    this.cancelPendingAnalysis();
    const editor = this.activeEditor();
    this.lastAnalysisKey = editor ? this.selectionKey(editor) : '';
    this.publishSnapshot();
  }

  private cancelPendingAnalysis(): void {
    this.analysisRevision++;
    clearTimeout(this.debounceTimer);
    this.debounceTimer = undefined;
  }

  private publishSnapshot(): void {
    this.state = {
      ...this.state,
      revision: this.analysisRevision,
      loading: false,
      status: this.tab.tree || this.contextState ? 'ready' : 'empty',
      updatedAt: Date.now(),
      ...this.panelStateFields(),
    };
    this.updateStatusBar();
    this.postState();
  }

  async newRelationTab(): Promise<void> {
    this.setPaneVisible('relation', true);
    if (!this.tab.root || !this.tab.tree) {
      this.showTransientError('请先分析一个符号。');
      return;
    }
    if (this.relationTabs.length >= 6) {
      this.showTransientError('最多同时打开 6 个 Relation 视图。');
      return;
    }
    const tab = new RelationTabState(`relation-${this.nextTabNumber++}`, this.tab.depth, this.tab.mode);
    tab.layout = this.tab.layout;
    this.maximized = false;
    // Expansion mutates nodes in place. Preserve parent cycles and the nodeMap
    // aliases within this copy, but never share mutable branches across tabs.
    tab.tree = structuredClone(this.tab.tree);
    tab.root = tab.tree.root.symbol ?? this.tab.root;
    tab.history = [{ root: tab.root, mode: tab.mode, depth: tab.depth }];
    tab.historyIndex = 0;
    tab.preview = this.contextState;
    this.relationTabs.push(tab);
    await this.selectRelationTab(tab.id);
  }

  async closeActiveRelationTab(): Promise<void> {
    await this.closeRelationTab(this.tab.id);
  }

  async closeRelationTab(tabId: string): Promise<void> {
    if (this.relationTabs.length <= 1) {
      return;
    }
    const index = this.relationTabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) {
      return;
    }
    this.relationTabs.splice(index, 1);
    if (!this.relationTabs.some(tab => tab.locked)) { this.hoverTarget = undefined; }
    if (this.relationTabs.length === 1) {
      this.maximized = false;
    }
    if (this.tab.id !== tabId) {
      this.state = {
        ...this.state,
        ...this.panelStateFields(),
        updatedAt: Date.now(),
      };
      this.postState();
      return;
    }
    const next = this.relationTabs[Math.min(index, this.relationTabs.length - 1)];
    await this.selectRelationTab(next.id);
  }

  async pickRelationTab(): Promise<string | undefined> {
    const items = this.relationTabsView().map(tab => ({
      id: tab.id,
      label: tab.label,
      description: [tab.active ? '当前' : '', tab.locked ? '已锁定' : ''].filter(Boolean).join(' · '),
    }));
    return (await vscode.window.showQuickPick(items, { title: '选择 Relation 视图' }))?.id;
  }

  async selectRelationTab(tabId: string): Promise<void> {
    if (tabId === this.tab.id) {
      return;
    }
    const tab = this.relationTabs.find((entry) => entry.id === tabId);
    if (!tab) {
      return;
    }
    this.cancelPendingAnalysis();
    if (this.panes.context && !this.contextLocked) {
      this.tab.preview = this.contextState;
      this.contextState = tab.preview ?? this.contextState;
      this.resetContextHistory();
    }
    this.tab = tab;
    // Refocusing the editor after a tab click isn't a new symbol selection.
    const editor = this.activeEditor();
    this.lastAnalysisKey = editor ? this.selectionKey(editor) : '';
    this.publishSnapshot();
  }

  async setRelationMode(mode: RelationMode): Promise<void> {
    if (!this.tab.root) {
      return;
    }
    const available = availableModesFor(this.tab.root);
    if (!available.some((entry) => entry.value === mode)) {
      this.showTransientError('当前符号不支持该关系类型。');
      return;
    }
    await this.rebuildRelation(true, mode);
  }

  async adjustDepth(delta: number): Promise<void> {
    const next = clampDepth(this.tab.depth + delta);
    if (next === this.tab.depth) {
      return;
    }
    await this.rebuildRelation(true, this.tab.mode, next);
  }

  async goToDefinition(): Promise<void> {
    if (this.contextState) {
      await this.openLocation(this.contextState.symbol.definition);
      return;
    }
    await vscode.commands.executeCommand('editor.action.revealDefinition');
  }

  async clear(): Promise<void> {
    this.cancelPendingAnalysis();
    this.hoverTarget = undefined;
    this.tab = new RelationTabState(`relation-${this.nextTabNumber++}`, this.tab.depth);
    this.relationTabs.splice(0, this.relationTabs.length, this.tab);
    this.maximized = false;
    this.contextLocked = false;
    this.contextState = undefined;
    this.contextHistory = [];
    this.contextHistoryIndex = -1;
    this.lastAnalysisKey = '';
    this.state = this.emptyState();
    this.updateStatusBar();
    this.postState();
  }

  async previewNodeForTests(nodeId: string, siteIndex?: number): Promise<void> {
    await this.previewNode(nodeId, undefined, siteIndex);
  }

  getStateForTests(): {
    state: PanelState;
    hasSnapshot: boolean;
    debug?: {
      name: string;
      definition: SourceLocation;
      declaration?: SourceLocation;
      nodes: number;
      depth: number;
      mode: RelationMode;
    };
  } {
    return {
      state: JSON.parse(JSON.stringify({ ...this.state, indexStatus: this.projectIndex.indexStatus })) as PanelState,
      hasSnapshot: Boolean(this.contextState || this.tab.tree),
      debug: this.tab.root
        ? {
            name: this.tab.root.name,
            definition: this.tab.root.definition,
            declaration: this.tab.root.declaration,
            nodes: this.tab.tree?.totalNodes ?? 0,
            depth: this.tab.tree?.depth ?? this.tab.depth,
            mode: this.tab.tree?.mode ?? this.tab.mode,
          }
        : undefined,
    };
  }

  private onEditorMoved(): void {
    if (!this.panes.context && !this.panes.relation) { return; }
    if (!this.followCursor || this.trackingMode === 'off' || Date.now() < this.suppressFollowUntil) {
      return;
    }
    if (this.contextLocked && this.tab.locked) {
      return;
    }
    if (!this.viewVisible) {
      if (this.autoReveal) {
        void this.openPanel(undefined, false);
      } else {
        return;
      }
    }
    const editor = this.activeEditor();
    if (!editor || !this.isSupportedDocument(editor.document)) {
      return;
    }
    this.scheduleAnalysis(false);
  }

  private scheduleAnalysis(manual: boolean, delayOverride?: number): void {
    const editor = this.activeEditor();
    if (!editor || !this.isSupportedDocument(editor.document)) {
      if (manual) {
        this.showTransientError('请先打开一个源代码文件。');
      }
      return;
    }

    this.lastEditor = editor;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    const configuration = vscode.workspace.getConfiguration('sourceInsight');
    const configuredDelay = configuration.get<number>('debounceMs') ?? 280;
    const delay = delayOverride ?? (manual ? 0 : Math.max(80, configuredDelay));
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      void this.runAnalysis(manual);
    }, delay);
  }

  private async runAnalysis(manual: boolean, scope: 'all' | 'missing' = 'all'): Promise<void> {
    const needContext = this.panes.context && (!this.contextState || (scope === 'all' && !this.contextLocked));
    const needRelation = this.panes.relation && (!this.tab.tree || (scope === 'all' && !this.tab.locked));
    if (!needContext && !needRelation) { return; }
    const editor = this.activeEditor();
    if (!editor || !this.isSupportedDocument(editor.document)) {
      return;
    }
    const key = this.selectionKey(editor);
    if (!manual && key && (this.analyzing?.revision === this.analysisRevision
      ? this.analyzing.key === key : key === this.lastAnalysisKey)) {
      return;
    }

    const revision = ++this.analysisRevision;
    this.analyzing = { key, revision };
    const start = performance.now();
    const stale = () => revision !== this.analysisRevision;
    this.state = {
      ...this.state,
      revision,
      loading: true,
      followCursor: this.followCursor,
      trackingMode: this.trackingMode,
      autoReveal: this.autoReveal,
      status: this.contextState || this.tab.tree ? 'ready' : 'loading',
      updatedAt: Date.now(),
    };
    this.postState();

    try {
      const resolution = await this.service.resolveEditorSymbol(
        editor,
        this.trackingMode,
        manual,
        stale,
      );
      if (stale()) {
        return;
      }
      const root = resolution.symbol;
      await this.service.findDeclarationFromReferences(root, stale).catch(() => undefined);
      const resolved = performance.now();
      if (stale()) {
        return;
      }

      const sameRoot = this.tab.root?.key === root.key;
      const available = availableModesFor(root);
      const mode = sameRoot && available.some((entry) => entry.value === this.tab.mode)
        ? this.tab.mode
        : defaultModeFor(root);
      const depth = this.tab.depth;

      let context = this.contextState?.context;
      let tree = this.tab.tree;
      if (needContext) {
        context = await this.service.getContext(
          root,
          'definition',
          resolution.matchSymbols,
          resolution.matches,
          0,
          stale,
        );
      }
      if (stale()) {
        return;
      }
      const previewed = performance.now();
      if (needRelation) {
        tree = await this.builder.build(root, mode, depth, stale);
      }
      if (stale()) {
        return;
      }

      if (needContext && this.panes.context && context) {
        this.contextState = {
          context,
          symbol: root,
          view: 'definition',
          matches: resolution.matches,
          matchSymbols: resolution.matchSymbols,
          activeMatch: 0,
        };
        this.resetContextHistory();
      }
      if (needRelation && this.panes.relation && tree) {
        this.tab.root = root;
        this.tab.tree = tree;
        this.tab.dirty = false;
        this.tab.mode = mode;
        this.tab.depth = depth;
        this.resetRelationHistory();
      }
      this.lastAnalysisKey = key;
      this.state = {
        revision,
        panes: this.panes,
        status: 'ready',
        loading: false,
        followCursor: this.followCursor,
        trackingMode: this.trackingMode,
        autoReveal: this.autoReveal,
        ...this.panelStateFields(),
        updatedAt: Date.now(),
      };
      this.updateStatusBar();
      this.postState();
      this.timing(`analysis resolve=${(resolved - start).toFixed(1)}ms context=${(previewed - resolved).toFixed(1)}ms `
        + `relation+publish=${(performance.now() - previewed).toFixed(1)}ms`, performance.now() - start);
    } catch (error) {
      this.handleAnalysisError(error, revision, manual);
    } finally {
      if (this.analyzing?.revision === revision) { this.analyzing = undefined; }
    }
  }

  private async rebuildRelation(pushHistory = false, mode = this.tab.mode, depth = this.tab.depth): Promise<void> {
    if (!this.tab.root) {
      return;
    }
    this.cancelPendingAnalysis();
    const revision = this.analysisRevision;
    const stale = () => revision !== this.analysisRevision;
    this.state = {
      ...this.state,
      revision,
      loading: true,
      status: 'ready',
      updatedAt: Date.now(),
    };
    this.postState();
    try {
      const tree = await this.builder.build(
        this.tab.root,
        mode,
        depth,
        stale,
      );
      if (stale()) {
        return;
      }
      this.tab.tree = tree;
      this.tab.mode = mode;
      this.tab.depth = depth;
      if (pushHistory) {
        this.pushRelationHistory();
      }
      this.state = {
        ...this.state,
        revision,
        loading: false,
        status: 'ready',
        ...this.panelStateFields(),
        updatedAt: Date.now(),
      };
      this.updateStatusBar();
      this.postState();
    } catch (error) {
      this.handleAnalysisError(error, revision, true);
    }
  }

  private async rebuildContext(
    symbol: HostSymbol,
    view: ContextViewKind,
    matches: ContextMatchView[],
    matchSymbols: HostSymbol[],
    activeMatch: number,
    pushHistory = true,
    focus?: ContextFocus,
  ): Promise<void> {
    const revision = ++this.analysisRevision;
    const stale = () => revision !== this.analysisRevision;
    this.state = {
      ...this.state,
      revision,
      loading: true,
      status: 'ready',
      updatedAt: Date.now(),
    };
    this.postState();
    try {
      const context = await this.service.getContext(
        symbol,
        view,
        matchSymbols,
        matches,
        activeMatch,
        stale,
        focus,
      );
      if (stale()) {
        return;
      }
      this.contextState = {
        context,
        symbol,
        view: context.activeView,
        matches,
        matchSymbols,
        activeMatch,
        focus,
      };
      if (pushHistory) {
        this.pushContextHistory(symbol, context.activeView);
      }
      this.state = {
        ...this.state,
        revision,
        loading: false,
        status: 'ready',
        ...this.panelStateFields(),
        updatedAt: Date.now(),
      };
      this.updateStatusBar();
      this.postState();
    } catch (error) {
      this.handleAnalysisError(error, revision, true);
    }
  }

  private async activateSymbol(
    symbol: HostSymbol,
    mode: RelationMode,
    matches: ContextMatchView[] = [{ index: 0, label: symbol.name, kindLabel: symbol.kindLabel, detail: symbol.detail }],
    matchSymbols = [symbol],
    activeMatch = 0,
  ): Promise<void> {
    if (this.tab.locked && this.tab.root?.key !== symbol.key) {
      this.showTransientError('当前 Relation 已锁定，请解锁或新建视图后再切换符号。');
      return;
    }
    this.cancelPendingAnalysis();
    const revision = this.analysisRevision;
    const stale = () => revision !== this.analysisRevision;
    await this.service.decorateDeclaration(symbol, stale).catch(() => undefined);
    await this.service.findDeclarationFromReferences(symbol, stale).catch(() => undefined);
    const available = availableModesFor(symbol);
    const effectiveMode = available.some((entry) => entry.value === mode)
      ? mode
      : available[0].value;
    const context = !this.panes.context || this.contextLocked ? undefined : await this.service.getContext(
      symbol,
      'definition',
      matchSymbols,
      matches,
      activeMatch,
      stale,
    );
    if (stale()) {
      return;
    }
    const tree = await this.builder.build(symbol, effectiveMode, this.tab.depth, stale);
    if (stale()) {
      return;
    }
    this.tab.root = symbol;
    if (context) {
      this.contextState = { context, symbol, view: 'definition', matches, matchSymbols, activeMatch };
      this.resetContextHistory();
    }
    this.tab.tree = tree;
    this.tab.mode = effectiveMode;
    this.resetRelationHistory();
    this.publishSnapshot();
  }

  async onWebviewMessage(message: WebviewMessage & { fromTab?: string }): Promise<void> {
    if (message.type === 'renderTiming') {
      if (['context', 'relation'].includes(message.stage) && Number.isFinite(message.ms) && Number.isFinite(message.rows)) {
        this.timing(`render ${message.stage} rows=${message.rows}`, message.ms);
      }
      return;
    }
    if (message.type === 'setPaneVisible') {
      this.setPaneVisible(message.pane, message.visible);
      return;
    }
    // The lock and refresh buttons also work on inactive tiles, without selecting them.
    if (message.type === 'refresh' && message.pane === 'relation') {
      const target = this.relationTabs.find(tab => tab.id === message.fromTab);
      if (target) { await this.refreshRelation(target, true); }
      return;
    }
    if (message.type === 'toggleLock' && message.pane === 'relation') {
      await this.toggleLock('relation', message.fromTab);
      return;
    }
    // Node ids are only unique inside a tree. Reject delayed actions after a tab change.
    if (message.fromTab && message.fromTab !== this.tab.id &&
        !['selectRelationTab', 'closeRelationTab', 'maximize', 'dock', 'detach', 'ready', 'rebuildIndex', 'openSettings'].includes(message.type)) {
      return;
    }
    switch (message.type) {
      case 'arrange':
        this.arrange(message.arrangement);
        break;
      case 'maximize':
        await this.toggleMaximize(message.tabId);
        break;
      case 'detach':
        await this.detach(message.pane);
        break;
      case 'dock':
        await this.dock();
        break;
      case 'ready':
        this.webviewReady = true;
        if (this.view) { this.windows.resetState(this.view.webview); }
        this.postState();
        this.flushPendingFocus();
        break;
      case 'openNode':
        await this.openNode(message.nodeId, message.siteIndex);
        break;
      case 'previewNode':
        await this.previewNode(message.nodeId, message.view, message.siteIndex);
        break;
      case 'nodeAction':
        await this.onNodeAction(message.nodeId, message.action, message.levels);
        break;
      case 'openContext':
        await this.openContext(message.line);
        break;
      case 'setMode':
        await this.setRelationMode(message.mode);
        break;
      case 'setDepth':
        await this.rebuildRelation(true, this.tab.mode, clampDepth(message.depth));
        break;
      case 'selectMatch':
        await this.selectMatch(message.index);
        break;
      case 'setContextView':
        await this.setContextView(message.view);
        break;
      case 'contextHistory':
        await this.navigateContextHistory(message.direction);
        break;
      case 'relationHistory':
        await this.navigateRelationHistory(message.direction);
        break;
      case 'toggleLock':
        await this.toggleLock(message.pane);
        break;
      case 'requestExpand':
        await this.expandNode(message.nodeId, message.levels ?? 1);
        break;
      case 'refresh':
        this.service.clearCaches();
        await this.runAnalysis(true);
        break;
      case 'rebuildIndex':
        await this.rebuildIndex();
        break;
      case 'openSettings':
        await vscode.commands.executeCommand('sourceInsight.openSettings');
        break;
      case 'toggleFollow':
        await this.toggleFollow();
        break;
      case 'focusPane':
        this.pendingFocus = message.pane;
        this.flushPendingFocus();
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(message.text);
        vscode.window.setStatusBarMessage('Source Insight: 已复制', 1600);
        break;
      case 'setLayout':
        this.tab.layout = message.layout;
        this.updatePanels();
        break;
      case 'newRelationTab':
        await this.newRelationTab();
        break;
      case 'closeRelationTab':
        await this.closeRelationTab(message.tabId);
        break;
      case 'selectRelationTab':
        await this.selectRelationTab(message.tabId);
        break;
      default:
        break;
    }
  }

  private async openNode(nodeId: string, siteIndex?: number): Promise<void> {
    const node = this.tab.tree?.nodeMap.get(nodeId);
    if (!node) {
      return;
    }
    const site = node.sites[siteIndex ?? 0] ?? node.sites[0];
    await this.openLocation(site?.location ?? node.openLocation);
  }

  private async previewNode(
    nodeId: string,
    view?: ContextViewKind,
    siteIndex?: number,
  ): Promise<void> {
    if (!this.panes.context || this.contextLocked) {
      return;
    }
    const node = this.tab.tree?.nodeMap.get(nodeId);
    if (!node) {
      return;
    }
    const root = this.tab.tree?.root.symbol;
    const site = node.sites[siteIndex ?? 0] ?? node.sites[0];
    if (site && root) {
      const owner = node.symbol ?? root;
      await this.rebuildContext(
        owner,
        'definition',
        [{ index: 0, label: owner.name, kindLabel: owner.kindLabel, detail: owner.detail }],
        [owner],
        0,
        true,
        {
          location: site.location,
          targetName: node.siteName ?? root.name,
          targetLocation: site.location,
        },
      );
      return;
    }
    if (!node.symbol) {
      return;
    }
    const symbol = node.symbol;
    let targetView: ContextViewKind = view ?? 'definition';
    if (!view) {
      if (node.role === 'declaration') {
        targetView = 'declaration';
      } else if (node.role === 'type') {
        targetView = 'definition';
      }
    }
    await this.rebuildContext(
      symbol,
      targetView,
      [{ index: 0, label: symbol.name, kindLabel: symbol.kindLabel, detail: symbol.detail }],
      [symbol],
      0,
      true,
    );
  }

  private async onNodeAction(
    nodeId: string,
    action: NodeAction,
    levels: number | undefined,
  ): Promise<void> {
    const node = this.tab.tree?.nodeMap.get(nodeId);
    if (!node) {
      return;
    }
    if (action === 'open') {
      await this.openNode(nodeId);
      return;
    }
    if (action === 'copy') {
      await vscode.env.clipboard.writeText(node.name);
      vscode.window.setStatusBarMessage(`Source Insight: 已复制 ${node.name}`, 1600);
      return;
    }
    if (action === 'expand') {
      await this.expandNode(nodeId, levels ?? 1);
      return;
    }
    if (action === 'collapse') {
      return;
    }
    if (action === 'revealInContext') {
      this.setPaneVisible('context', true);
      await this.previewNode(nodeId);
      return;
    }
    if (!node.symbol) {
      this.showTransientError('该节点没有可分析的符号。');
      return;
    }
    const map: Record<string, RelationMode> = {
      showCallers: 'callers',
      showCallees: 'callees',
      showReferences: 'references',
      showType: 'type',
      showContains: 'contains',
      showDerived: 'derived',
      showInstances: 'instances',
      showMemberAccess: 'memberAccess',
      showDeclarations: 'declarations',
      setRoot: defaultModeFor(node.symbol),
    };
    const mode = map[action] ?? defaultModeFor(node.symbol);
    await this.activateSymbol(node.symbol, mode);
  }

  private async expandNode(nodeId: string, levels: number): Promise<void> {
    if (!this.tab.tree) {
      return;
    }
    const revision = ++this.analysisRevision;
    const stale = () => revision !== this.analysisRevision;
    const tree = await this.builder.expandNode(
      this.tab.tree,
      nodeId,
      Math.max(1, Math.min(3, Math.round(levels))),
      stale,
    );
    if (stale()) {
      return;
    }
    this.treeViews.delete(tree);
    this.tab.tree = tree;
    this.state = {
      ...this.state,
      revision,
      loading: false,
      status: 'ready',
      ...this.panelStateFields(),
      updatedAt: Date.now(),
    };
    this.updateStatusBar();
    this.postState();
  }

  private async selectMatch(index: number): Promise<void> {
    const current = this.contextState;
    const symbol = current?.matchSymbols[index];
    if (!symbol || !current || this.contextLocked) {
      return;
    }
    if (!this.panes.relation || this.tab.locked) {
      await this.rebuildContext(symbol, 'definition', current.matches, current.matchSymbols, index);
      return;
    }
    const available = availableModesFor(symbol);
    const mode = available.some((entry) => entry.value === this.tab.mode)
      ? this.tab.mode
      : defaultModeFor(symbol);
    await this.activateSymbol(symbol, mode, current.matches, current.matchSymbols, index);
  }

  private async setContextView(view: ContextViewKind): Promise<void> {
    if (!this.contextState) {
      return;
    }
    if (!this.contextState.context.availableViews.includes(view)) {
      return;
    }
    await this.rebuildContext(
      this.contextState.symbol,
      view,
      this.contextState.matches,
      this.contextState.matchSymbols,
      this.contextState.activeMatch,
      true,
    );
  }

  private async openContext(line?: number): Promise<void> {
    if (!this.contextState) {
      return;
    }
    const state = this.contextState;
    let location = state.context.focusLocation ?? state.symbol.definition;
    if (!state.context.focusLocation && state.view === 'declaration' && state.symbol.declaration) {
      location = state.symbol.declaration;
    } else if (!state.context.focusLocation && state.view === 'type' && state.context.typeSymbol) {
      location = state.context.typeSymbol.definition;
    }
    if (line !== undefined) {
      location = {
        ...location,
        startLine: line,
        endLine: line,
        startCharacter: 0,
        endCharacter: 0,
      };
    }
    await this.openLocation(location);
  }

  private async navigateContextHistory(direction: 'back' | 'forward'): Promise<void> {
    const next = this.contextHistoryIndex + (direction === 'back' ? -1 : 1);
    const entry = this.contextHistory[next];
    if (!entry) {
      return;
    }
    this.contextHistoryIndex = next;
    await this.rebuildContext(
      entry.symbol,
      entry.view,
      [{ index: 0, label: entry.symbol.name, kindLabel: entry.symbol.kindLabel, detail: entry.symbol.detail }],
      [entry.symbol],
      0,
      false,
    );
  }

  private async navigateRelationHistory(direction: 'back' | 'forward'): Promise<void> {
    const next = this.tab.historyIndex + (direction === 'back' ? -1 : 1);
    const entry = this.tab.history[next];
    if (!entry) {
      return;
    }
    this.cancelPendingAnalysis();
    const revision = this.analysisRevision;
    const stale = () => revision !== this.analysisRevision;
    const tree = await this.builder.build(entry.root, entry.mode, entry.depth, stale);
    if (stale()) {
      return;
    }
    this.tab.historyIndex = next;
    this.tab.root = entry.root;
    this.tab.mode = entry.mode;
    this.tab.depth = entry.depth;
    this.tab.tree = tree;
    this.publishSnapshot();
  }

  private pushContextHistory(symbol: HostSymbol, view: ContextViewKind): void {
    this.contextHistory = this.contextHistory.slice(0, this.contextHistoryIndex + 1);
    this.contextHistory.push({ symbol, view });
    if (this.contextHistory.length > 40) {
      this.contextHistory.shift();
    }
    this.contextHistoryIndex = this.contextHistory.length - 1;
  }

  private resetContextHistory(): void {
    if (!this.contextState) {
      return;
    }
    this.contextHistory = [{ symbol: this.contextState.symbol, view: this.contextState.view }];
    this.contextHistoryIndex = 0;
  }

  private pushRelationHistory(tab = this.tab): void {
    if (!tab.root) {
      return;
    }
    tab.history = tab.history.slice(0, tab.historyIndex + 1);
    tab.history.push({
      root: tab.root,
      mode: tab.mode,
      depth: tab.depth,
    });
    if (tab.history.length > 30) {
      tab.history.shift();
    }
    tab.historyIndex = tab.history.length - 1;
  }

  private resetRelationHistory(): void {
    if (!this.tab.root) {
      return;
    }
    this.tab.history = [{
      root: this.tab.root,
      mode: this.tab.mode,
      depth: this.tab.depth,
    }];
    this.tab.historyIndex = 0;
  }

  private async openLocation(location: SourceLocation): Promise<void> {
    try {
      const uri = vscode.Uri.parse(location.uri);
      const range = new vscode.Range(
        location.startLine,
        location.startCharacter,
        location.endLine,
        location.endCharacter,
      );
      this.suppressFollowUntil = Date.now() + 1200;
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false,
        viewColumn: this.lastEditor?.viewColumn,
        selection: range,
      });
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      this.lastEditor = editor;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      vscode.window.showErrorMessage(`Source Insight: 无法打开位置：${message}`);
    }
  }

  private panelStateFields(): Pick<PanelState, 'context' | 'relation' | 'arrangement' | 'maximized' | 'otherRelations'> {
    return {
      context: this.contextState ? this.toContextView(this.contextState) : undefined,
      relation: this.tab.tree ? this.toRelationView(this.tab.tree) : undefined,
      arrangement: this.arrangement,
      maximized: this.maximized,
      otherRelations: this.arrangement !== 'single' && !this.maximized
        ? this.relationTabs.flatMap(tab => tab !== this.tab && tab.tree ? [this.toRelationView(tab.tree, tab)] : [])
        : undefined,
    };
  }

  private relationTabsView(): RelationTabView[] {
    return this.relationTabs.map((tab, index) => {
      const options = tab.root ? availableModesFor(tab.root) : [];
      const mode = options.find(entry => entry.value === tab.mode)?.label ?? tab.mode;
      return {
        id: tab.id,
        label: `${index + 1} · ${tab.root?.name ?? '未选择'} · ${mode}`,
        active: tab === this.tab,
        locked: tab.locked,
      };
    });
  }

  private toContextView(state: ContextPaneState): ContextView {
    const context = state.context;
    const config = readConfig();
    const filePath = vscode.Uri.parse(context.fileUri).fsPath;
    return {
      symbolName: context.symbol.name,
      targetName: context.targetName,
      fileName: fileNameFromUri(context.fileUri),
      filePath,
      kindLabel: context.symbol.kindLabel,
      isFunction: context.symbol.isFunction,
      languageId: context.languageId,
      matches: context.matches,
      activeMatch: state.activeMatch,
      availableViews: context.availableViews,
      activeView: state.view,
      contentId: context.contentId,
      lines: context.lines,
      startLine: context.startLine,
      endLine: context.endLine,
      targetStartLine: context.targetStartLine,
      targetEndLine: context.targetEndLine,
      targetStartCharacter: context.targetStartCharacter,
      targetEndCharacter: context.targetEndCharacter,
      truncatedTop: context.truncatedTop,
      truncatedBottom: context.truncatedBottom,
      totalLines: context.totalLines,
      typeName: context.typeSymbol?.name,
      showLineNumbers: config.contextLineNumbers,
      locked: this.contextLocked,
      canGoBack: this.contextHistoryIndex > 0,
      canGoForward: this.contextHistoryIndex >= 0 &&
        this.contextHistoryIndex < this.contextHistory.length - 1,
      notice: context.notice,
    };
  }

  private toRelationView(tree: HostRelationTree, tab = this.tab): RelationView {
    const relationRoot = tree.root.symbol ?? tab.root;
    const available = relationRoot
      ? availableModesFor(relationRoot)
      : [{ value: tree.mode, label: '引用' }];
    const config = readConfig();
    let nodes = this.treeViews.get(tree);
    if (!nodes) {
      nodes = {
        treeId: ++this.nextTreeId,
        root: this.toNodeView(tree.root),
        declaration: tree.declaration ? this.toNodeView(tree.declaration) : undefined,
        left: tree.left.map(node => this.toNodeView(node)),
        right: tree.right.map(node => this.toNodeView(node)),
      };
      this.treeViews.set(tree, nodes);
    }
    return {
      layout: tab.layout,
      rootKey: relationRoot?.key ?? tree.root.name,
      ...nodes,
      mode: tree.mode,
      modeLabel: available.find((entry) => entry.value === tree.mode)?.label ?? '关系',
      availableModes: available,
      depth: tree.depth,
      maxDepth: MAX_DEPTH,
      rootName: tree.root.name,
      rootKindLabel: tree.root.kindLabel,
      isFunction: Boolean(relationRoot?.isFunction),
      counts: tree.counts,
      totalNodes: tree.totalNodes,
      warnings: tree.warnings,
      locked: tab.locked,
      refreshing: Boolean(tab.refreshToken),
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex >= 0 && tab.historyIndex < tab.history.length - 1,
      showLocations: config.showLocations,
      graph: {
        lineStyle: config.relationLineStyle,
        spacing: config.relationSpacing,
        arrows: config.relationArrows,
        shadow: config.relationNodeShadow,
      },
      tabs: this.relationTabsView(),
      activeTabId: tab.id,
    };
  }

  private toNodeView(node: HostNode): RelationNodeView {
    return {
      id: node.id,
      name: node.name,
      role: node.role,
      kindLabel: node.kindLabel,
      count: node.count > 1 ? node.count : undefined,
      readCount: node.readCount || undefined,
      writeCount: node.writeCount || undefined,
      sites: node.sites.length > 0
        ? node.sites.map((site) => ({
            line: site.location.startLine + 1,
            role: site.role,
          }))
        : undefined,
      expandable: node.expandable || node.children.length > 0,
      isFunction: node.symbol?.isFunction,
      isContainer: node.symbol?.isContainer,
      isVariable: node.symbol?.isVariable,
      tags: node.tags && node.tags.length > 0 ? node.tags : undefined,
      hasSymbol: Boolean(node.symbol),
      locationLabel: node.locationLabel,
      children: node.children.map((child) => this.toNodeView(child)),
    };
  }

  private handleAnalysisError(error: unknown, revision: number, manual: boolean): void {
    if (revision !== this.analysisRevision || error instanceof AnalysisCancelledError) {
      return;
    }
    if (error instanceof NoSymbolError || error instanceof NoDefinitionError) {
      this.state.loading = false;
      if (manual) {
        if (!this.contextState && !this.tab.tree) {
          this.state = {
            ...this.emptyState(),
            revision,
            notice: error.message,
          };
        } else {
          this.showTransientError(error.message);
        }
      }
      this.state.revision = revision;
      this.postState();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.log.appendLine(`Analysis failed: ${message}`);
    if (manual) {
      this.showTransientError(`分析失败：${message}`);
    }
    this.state = {
      ...this.state,
      revision,
      loading: false,
      status: this.contextState || this.tab.tree ? this.state.status : 'error',
      error: this.contextState || this.tab.tree ? undefined : message,
      updatedAt: Date.now(),
    };
    this.updateStatusBar();
    this.postState();
  }

  private timing(stage: string, ms: number): void {
    if (this.state.performanceLogging) { this.log.appendLine(`[perf] ${stage} ${ms.toFixed(1)}ms`); }
  }

  private postState(): void {
    this.scheduleRefresh();
    this.state.performanceLogging = vscode.workspace.getConfiguration('sourceInsight').get<boolean>('performanceLogging', false);
    this.state.indexStatus = this.projectIndex.indexStatus;
    this.state.revision = this.analysisRevision;
    this.state.followCursor = this.followCursor;
    this.state.trackingMode = this.trackingMode;
    this.state.autoReveal = this.autoReveal;
    this.windows.showState(this.state);
    if (this.view?.visible && this.webviewReady) {
      this.windows.sendState(this.view.webview, this.state, this.windows.dockLayout);
    }
  }

  private flushPendingFocus(): void {
    if (!this.view || !this.webviewReady) {
      return;
    }
    const pane = this.pendingFocus;
    if (!pane) {
      return;
    }
    this.pendingFocus = undefined;
    void this.view.webview.postMessage({ type: 'focusPane', pane });
  }

  private updateStatusBar(): void {
    if (this.contextState) {
      const symbol = this.contextState.symbol;
      const shortName = symbol.name.length > 30 ? `${symbol.name.slice(0, 29)}…` : symbol.name;
      this.statusContext.text = `${this.contextLocked ? '$(lock) ' : ''}$(symbol-method) ${shortName}`;
      this.statusContext.tooltip = `${symbol.name} · ${symbol.kindLabel}`;
    } else {
      this.statusContext.text = '$(symbol-method) Source Insight';
      this.statusContext.tooltip = 'Source Insight Context 窗口';
    }

    if (this.tab.tree) {
      const root = this.tab.tree.root;
      const counts = this.tab.tree.counts;
      const detail = this.tab.mode === 'callees'
        ? `${counts.callees} 被调用`
        : this.tab.mode === 'both'
          ? `${counts.callers} 调用者 / ${counts.callees} 被调用`
          : this.tab.mode === 'contains'
            ? `${counts.members} 成员`
            : `${counts.callers || counts.references} 关系`;
      this.statusRelation.text = `${this.tab.locked ? '$(lock) ' : ''}$(references) ${detail}`;
      this.statusRelation.tooltip = `${root.name} · ${this.tab.depth} 层 · ${detail}`;
    } else {
      this.statusRelation.text = '$(references) Relation';
      this.statusRelation.tooltip = 'Source Insight Relation 窗口';
    }
  }

  private activeEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (active && this.isSupportedDocument(active.document)) {
      return active;
    }
    if (this.lastEditor && this.isSupportedDocument(this.lastEditor.document)) {
      return this.lastEditor;
    }
    return active;
  }

  private isSupportedDocument(document: vscode.TextDocument): boolean {
    const scheme = document.uri.scheme;
    if (['output', 'debug', 'vscode', 'git', 'gitlens', 'search-editor'].includes(scheme)) {
      return false;
    }
    return document.uri.toString() !== '' && !isFontOrXml(document.uri.fsPath);
  }

  private selectionKey(editor: vscode.TextEditor): string {
    const document = editor.document;
    const selection = editor.selection;
    const range = selection.isEmpty ? document.getWordRangeAtPosition(selection.active, WORD_PATTERN) : undefined;
    const start = range?.start ?? selection.anchor;
    const end = range?.end ?? selection.active;
    return [
      document.uri.toString(),
      document.version,
      start.line, start.character, end.line, end.character,
      this.trackingMode,
    ].join(':');
  }

  private showTransientError(message: string): void {
    vscode.window.setStatusBarMessage(`Source Insight: ${message}`, 5000);
  }

  private emptyState(): PanelState {
    return {
      revision: this.analysisRevision,
      panes: this.panes,
      status: 'empty',
      arrangement: this.arrangement,
      maximized: this.maximized,
      loading: false,
      followCursor: this.followCursor,
      trackingMode: this.trackingMode,
      autoReveal: this.autoReveal,
      updatedAt: Date.now(),
    };
  }

  dispose(): void {
    this.analysisRevision += 1;
    clearTimeout(this.refreshTimer);
    this.relationTabs.length = 0;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
  }
}

function clampDepth(value: number): number {
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.min(MAX_DEPTH, Math.max(1, Math.round(value)));
}

function readTrackingMode(value: unknown): TrackingMode {
  if (value === 'enclosing' || value === 'off') {
    return value;
  }
  return 'symbol';
}


