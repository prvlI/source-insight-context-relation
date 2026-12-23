import * as vscode from 'vscode';
import type { HostMessage, PaneLayout, PanelState, RelationView, WebviewMessage } from './protocol';
import { getWebviewHtml } from './webview';

const titles = { both: 'Source Insight', context: 'Source Insight · Context', relation: 'Source Insight · Relation' };

/** The dock and auxiliary windows share one controller and one project index. */
export class FloatingViews implements vscode.Disposable {
  private readonly panels = new Map<PaneLayout, vscode.WebviewPanel>();
  private readonly sent = new WeakMap<vscode.Webview, { contentId?: number; trees: Set<number> }>();
  private opening = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly receive: (message: WebviewMessage) => void,
    private readonly changed: () => void,
    private readonly focusDock: () => Promise<void>,
  ) {}

  get visible(): boolean {
    return [...this.panels.values()].some(panel => panel.visible);
  }

  get dockLayout(): PaneLayout | 'none' {
    if (this.panels.has('both') || this.panels.size === 2) {
      return 'none';
    }
    if (this.panels.has('context')) { return 'relation'; }
    if (this.panels.has('relation')) { return 'context'; }
    return 'both';
  }

  showState(state: PanelState): void {
    for (const [display, panel] of this.panels) {
      if (panel.visible) {
        this.sendState(panel.webview, state, display);
      } else {
        this.resetState(panel.webview);
      }
    }
  }

  resetState(webview: vscode.Webview): void { this.sent.delete(webview); }

  /** Webview messages are ordered. Only reference snapshots in the immediately
   * preceding message for this exact window; ready always starts with a full state. */
  sendState(webview: vscode.Webview, state: PanelState, display: PaneLayout | 'none'): void {
    // Project before tracking IDs. Maximizing Relation hides Context only in a shared window.
    const { panes, maximized, arrangement } = state;
    const relation = panes.relation && (display === 'both' || display === 'relation') ? state.relation : undefined;
    const context = panes.context && (display === 'both' || display === 'context') && !(maximized && relation)
      ? state.context : undefined;
    const split = relation && !maximized && arrangement !== 'single' && relation.tabs.length > 1;

    const previous = this.sent.get(webview);
    const trees = new Set<number>();
    const compact = (view: RelationView) => {
      trees.add(view.treeId);
      if (!previous?.trees.has(view.treeId)) { return view; }
      const { root, declaration, left, right, ...metadata } = view;
      return metadata;
    };
    const payload = {
      ...state,
      // Context and toolbar actions still target the current tab when its tree is elsewhere.
      activeTabId: relation ? undefined : state.relation?.activeTabId,
      context: context && previous?.contentId === context.contentId ? { ...context, lines: undefined } : context,
      relation: relation && compact(relation),
      otherRelations: split ? state.otherRelations?.map(compact) : undefined,
    };
    this.sent.set(webview, { contentId: context?.contentId, trees });
    void webview.postMessage({ type: 'state', state: payload, display }).then(
      delivered => { if (!delivered) { this.resetState(webview); } },
      () => this.resetState(webview),
    );
  }

  broadcast(message: HostMessage): void {
    for (const panel of this.panels.values()) {
      if (panel.visible) { void panel.webview.postMessage(message); }
    }
  }

  send(pane: 'context' | 'relation', message: HostMessage, focus = false): boolean {
    const panel = this.panels.get(pane) ?? this.panels.get('both');
    if (!panel) { return false; }
    if (focus) { panel.reveal(panel.viewColumn); }
    void panel.webview.postMessage(message);
    return true;
  }

  async dock(pane?: PaneLayout): Promise<void> {
    for (const [key, panel] of this.panels) {
      if (!pane || key === pane) {
        this.panels.delete(key);
        panel.dispose();
      }
    }
    this.changed();
    await this.focusDock();
  }

  closePane(pane: 'context' | 'relation'): void {
    const panel = this.panels.get(pane);
    if (!panel) { return; }
    this.panels.delete(pane);
    panel.dispose();
  }

  open(pane: PaneLayout): Promise<void> {
    const next = this.opening.then(() => this.create(pane));
    this.opening = next.catch(() => undefined);
    return next;
  }

  private async newWindowColumn(): Promise<vscode.ViewColumn | undefined> {
    // Moving the active editor is racy when several windows gain focus in
    // succession. Create a new group first, leaving all existing tabs untouched.
    const command = 'workbench.action.newEmptyEditorWindow';
    if ((await vscode.commands.getCommands(true)).includes(command)) {
      const groups = vscode.window.tabGroups;
      const before = new Set(groups.all.map(group => group.viewColumn));
      let listener: vscode.Disposable | undefined;
      let timer: NodeJS.Timeout | undefined;
      const opened = new Promise<vscode.ViewColumn>(resolve => {
        listener = groups.onDidChangeTabGroups(event => {
          const group = event.opened.find(entry => !before.has(entry.viewColumn) && !entry.tabs.length);
          if (group) { resolve(group.viewColumn); }
        });
      });
      try {
        await vscode.commands.executeCommand(command);
        // Cursor may report the new window after executeCommand has resolved.
        return await Promise.race([
          opened,
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2500); }),
        ]);
      } catch (error) {
        console.warn('Source Insight: unable to create an editor window', error);
      } finally {
        clearTimeout(timer);
        listener?.dispose();
      }
    }
    return undefined;
  }

  private async create(pane: PaneLayout): Promise<void> {
    if (this.disposed || !Object.hasOwn(titles, pane)) { return; }
    const existing = this.panels.get(pane);
    if (existing) {
      existing.reveal(existing.viewColumn);
      return;
    }
    const viewType = `sourceInsight.floating.${pane}`;
    const column = await this.newWindowColumn();
    if (this.disposed) { return; }
    const panel = vscode.window.createWebviewPanel(viewType, titles[pane], column ?? vscode.ViewColumn.Active, {
      enableScripts: true,
      enableForms: false,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    });
    this.panels.set(pane, panel);
    const listeners = [
      panel.webview.onDidReceiveMessage((message: WebviewMessage) => {
        if (this.panels.get(pane) !== panel) { return; }
        if (message.type === 'ready') {
          this.resetState(panel.webview);
          this.changed();
        } else if (message.type === 'dock') {
          void this.dock(pane);
        } else {
          this.receive(message);
        }
      }),
      panel.onDidChangeViewState(() => this.changed()),
    ];
    panel.onDidDispose(() => {
      listeners.forEach(listener => listener.dispose());
      if (this.panels.get(pane) === panel) {
        this.panels.delete(pane);
        // A native close hides the standalone pane; "停靠" removes the entry before disposal.
        if (pane === 'both') {
          this.changed();
        } else {
          this.receive({ type: 'setPaneVisible', pane, visible: false });
        }
      }
    });
    panel.webview.html = getWebviewHtml(panel.webview, this.extensionUri, pane);
    if (column === undefined) {
      void vscode.window.showWarningMessage(`未能确认 ${titles[pane]} 已独立弹出。如果仍显示为编辑器标签，可将此标签拖出主窗口。`);
    }
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    const panels = [...this.panels.values()];
    this.panels.clear();
    panels.forEach(panel => panel.dispose());
  }
}
