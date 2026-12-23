(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  const els = {
    app: $('app'),
    loadingBar: $('loading-bar'),
    providerState: $('provider-state'),
    trackingState: $('tracking-state'),
    followButton: $('follow-button'),
    indexButton: $('index-button'),
    settingsButton: $('settings-button'),
    split: $('split'),
    contextPane: $('context-pane'),
    relationPane: $('relation-pane'),
    splitter: $('splitter'),
    contextTitle: $('context-title'),
    contextFile: $('context-file'),
    kindBadge: $('kind-badge'),
    matchNav: $('match-nav'),
    matchLabel: $('match-label'),
    matchPrev: $('match-prev'),
    matchNext: $('match-next'),
    contextBack: $('context-back'),
    contextForward: $('context-forward'),
    contextLock: $('context-lock'),
    openContextButton: $('open-context-button'),
    contextViewbar: $('context-viewbar'),
    viewDefinition: $('view-definition'),
    viewDeclaration: $('view-declaration'),
    viewType: $('view-type'),
    typeName: $('type-name'),
    contextBody: $('context-body'),
    contextPlaceholder: $('context-placeholder'),
    codeScroll: $('code-scroll'),
    contextNotice: $('context-notice'),
    codeTable: $('code-table'),
    contextFooter: $('context-footer'),
    contextSummary: $('context-summary'),
    copyContextButton: $('copy-context-button'),
    gotoButton: $('goto-button'),
    relationTabList: $('relation-tab-list'),
    newRelationTab: $('new-relation-tab'),
    relationTitle: $('relation-title'),
    relationKindBadge: $('relation-kind-badge'),
    relationBack: $('relation-back'),
    relationForward: $('relation-forward'),
    relationLock: $('relation-lock'),
    relationRefreshButton: $('relation-refresh-button'),
    layoutHorizontal: $('layout-horizontal'),
    layoutVertical: $('layout-vertical'),
    layoutOutline: $('layout-outline'),
    relationMode: $('relation-mode'),
    depthMinus: $('depth-minus'),
    depthPlus: $('depth-plus'),
    depthValue: $('depth-value'),
    relationCounts: $('relation-counts'),
    expandAllButton: $('expand-all-button'),
    collapseAllButton: $('collapse-all-button'),
    relationBody: $('relation-body'),
    relationPlaceholder: $('relation-placeholder'),
    relationWarnings: $('relation-warnings'),
    relationFooter: $('relation-footer'),
    relationSummary: $('relation-summary'),
    emptyState: $('empty-state'),
    emptyTitle: $('empty-title'),
    emptyCopy: $('empty-copy'),
    emptyNote: $('empty-note'),
    emptyRefresh: $('empty-refresh'),
    emptyFollow: $('empty-follow'),
    nodeMenu: $('node-menu'),
    nodeMenuTitle: $('node-menu-title'),
    nodeMenuItems: $('node-menu-items'),
    toast: $('toast'),
  };

  const defaultEmptyCopy = els.emptyCopy.innerHTML;
  const savedState = vscode.getState() || {};
  let splitRatio = typeof savedState.splitRatio === 'number'
    ? clamp(savedState.splitRatio, 0.28, 0.72)
    : 0.49;
  let state = {
    status: 'empty',
    loading: false,
    followCursor: true,
    trackingMode: 'symbol',
    autoReveal: false,
  };
  let contextWindow;
  let contextFrame = 0;
  const overscan = 12;
  const lineMeasure = document.createElement('div');
  lineMeasure.className = 'code-line-measure';
  lineMeasure.setAttribute('aria-hidden', 'true');
  els.codeScroll.appendChild(lineMeasure);
  let menuNodeId = '';
  let menuTabId = '';
  const graphs = new Map();
  let toastTimer = 0;
  const ROLE_LABEL = {
    definition: '定义',
    declaration: '声明',
    caller: '调用者',
    callee: '被调用',
    reference: '引用',
    member: '成员',
    type: '类型',
    derived: '派生',
    global: '全局',
  };

  const VIEW_LABEL = {
    definition: '定义',
    declaration: '声明',
    type: '类型',
  };

  const TRACKING_LABEL = {
    symbol: '符号',
    enclosing: '所在函数',
    off: '已关闭',
  };

  function post(message) {
    vscode.postMessage({ fromTab: state.relation?.activeTabId ?? state.activeTabId, ...message });
  }

  function reportTiming(stage, start, rows) {
    if (state.performanceLogging && rows > 0) {
      post({ type: 'renderTiming', stage, ms: performance.now() - start, rows });
    }
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, '&#96;');
  }

  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => els.toast.classList.remove('is-visible'), 2200);
  }

  function saveUiState() {
    const old = vscode.getState() || {};
    vscode.setState(Object.assign({}, old, { splitRatio }));
  }

  function hasData() {
    return Boolean(state.context || state.relation);
  }

  function renderPanes() {
    const host = document.body.dataset.host;
    const panes = state.panes ?? { context: true, relation: true };
    const context = panes.context && (host === 'both' || host === 'context');
    const relation = panes.relation && (host === 'both' || host === 'relation');
    const display = context && relation ? 'both' : context ? 'context' : relation ? 'relation' : 'none';
    document.body.dataset.display = display;
    $('closed-note').hidden = panes.context || panes.relation;
    $('detached-note').hidden = !panes.context && !panes.relation;
    for (const button of document.querySelectorAll('[data-toggle-pane]')) {
      const pane = button.dataset.togglePane;
      const shown = panes[pane] && !(pane === 'context' && display === 'both' && state.maximized);
      button.classList.toggle('is-active', shown);
      button.setAttribute('aria-pressed', String(shown));
      button.title = `${shown ? '关闭' : '打开'} ${button.textContent}`;
    }
    if (!relation) { closeNodeMenu(); }
    return display;
  }

  const indexLabels = {
    idle: '尚未建立', disabled: '工程索引已关闭', scanning: '正在扫描工作区',
    building: '正在重建', updating: '正在增量更新', pending: '文件有变化，等待更新',
    ready: '已覆盖全部扫描文件', partial: '部分文件未覆盖', empty: '未找到可索引文件', error: '扫描失败',
  };
  function renderIndex(status) {
    if (!status) { return; }
    const { phase, percent, total, current, pending, skipped, failed, error } = status;
    const busy = ['scanning', 'building', 'updating'].includes(phase);
    const label = phase === 'scanning' ? '…' : phase === 'disabled' ? '关'
      : phase === 'error' ? '!' : `${percent}%`;
    const tooltip = [
      `C 符号索引 · ${indexLabels[phase]}${total ? `（${current}/${total}，${percent}%）` : ''}`,
      total && `待更新 ${pending} · 超限跳过 ${skipped} · 失败 ${failed}`,
      error,
      '范围：工作区内的 C、头文件和汇编文件，排除构建等目录。覆盖率不代表符号解析准确率。',
      phase === 'disabled' ? '请在设置中开启 sourceInsight.enableProjectIndex' : !busy && '点击重建 C 符号索引',
    ].filter(Boolean).join('\n');
    for (const stop of $('index-fill').children) {
      stop.setAttribute('offset', `${phase === 'scanning' ? 0 : percent}%`);
    }
    $('index-percent').textContent = label;
    els.indexButton.title = tooltip;
    els.indexButton.setAttribute('aria-label', tooltip);
    els.indexButton.setAttribute('aria-busy', String(busy));
    els.indexButton.disabled = busy;
  }

  function render() {
    renderIndex(state.indexStatus);
    const display = renderPanes();
    const data = display === 'context' ? Boolean(state.context)
      : display === 'relation' ? Boolean(state.relation) : hasData();
    document.body.classList.toggle('maximized', Boolean(state.maximized && state.relation));
    const busy = Boolean(state.loading);
    els.app.classList.toggle('is-empty', !data);
    els.emptyState.hidden = data;
    els.loadingBar.classList.toggle('is-active', busy);
    els.followButton.classList.toggle('is-active', Boolean(state.followCursor));
    els.followButton.setAttribute('aria-pressed', String(Boolean(state.followCursor)));
    els.followButton.title = state.followCursor
      ? '正在跟随编辑器光标（点击暂停）'
      : '光标跟随已暂停（点击开启）';
    els.trackingState.textContent = `跟踪: ${TRACKING_LABEL[state.trackingMode] || '符号'}`;
    els.trackingState.classList.toggle('is-off', state.trackingMode === 'off');

    renderEmptyState(data, busy);
    renderProviderState(data, busy);

    if (!state.context && contextWindow) {
      contextWindow = undefined;
      els.codeTable.replaceChildren();
      els.codeScroll.hidden = true;
      els.contextFooter.hidden = true;
    }
    if (!hasData()) {
      for (const graph of graphs.values()) { graph.dispose(); }
      graphs.clear();
      closeNodeMenu();
      return;
    }
    const contextVisible = display === 'context' || (display === 'both' && !document.body.classList.contains('maximized'));
    if (state.context && contextVisible) {
      renderContext(state.context);
    }
    if (state.relation && (display === 'both' || display === 'relation')) {
      const start = state.performanceLogging ? performance.now() : 0;
      const rows = renderRelation(state.relation);
      reportTiming('relation', start, rows);
    }
  }

  function renderProviderState(data, busy) {
    const display = document.body.dataset.display;
    const context = display === 'relation' ? undefined : state.context;
    const relation = display === 'context' ? undefined : state.relation;
    els.providerState.hidden = display === 'none';
    els.providerState.classList.toggle('is-busy', busy);
    if (busy) {
      const name = relation?.rootName || context?.symbolName || '';
      els.providerState.textContent = name ? `分析 ${name}…` : '正在分析…';
      return;
    }
    if (!data) {
      els.providerState.textContent = '等待选择符号';
      return;
    }
    const kind = context?.kindLabel || relation?.rootKindLabel || '符号';
    els.providerState.textContent = kind;
    els.providerState.title = relation?.rootName || context?.symbolName || '';
  }

  function renderEmptyState(data, busy) {
    if (data) {
      return;
    }
    els.emptyState.classList.toggle('is-busy', busy);
    els.emptyCopy.innerHTML = defaultEmptyCopy;
    els.emptyNote.classList.remove('is-error');
    els.emptyRefresh.disabled = busy;
    els.emptyFollow.classList.toggle('is-active', Boolean(state.followCursor));
    els.emptyFollow.textContent = state.followCursor ? '暂停光标跟随' : '开启光标跟随';

    if (state.status === 'error') {
      els.emptyTitle.textContent = '分析失败';
      els.emptyCopy.textContent =
        '无法读取当前符号。请确认文件已保存、Language Server 已就绪，然后重试。';
      els.emptyNote.textContent = state.error || '';
      els.emptyNote.classList.add('is-error');
      return;
    }
    if (busy) {
      els.emptyTitle.textContent = '正在读取上下文与关系…';
      els.emptyCopy.textContent = '第一次分析可能需要等待 Language Server 建立索引。';
      els.emptyNote.textContent = state.context?.symbolName || state.relation?.rootName || '';
      return;
    }
    els.emptyTitle.textContent = '把光标放在函数或变量上';
    els.emptyNote.textContent = state.notice || '';
  }

  /* ------------------------------------------------------------- context */

  function renderContext(context) {
    const start = state.performanceLogging ? performance.now() : 0;
    els.contextTitle.textContent = context.symbolName;
    els.contextTitle.title = context.symbolName;
    els.contextFile.hidden = !context.fileName;
    els.contextFile.textContent = context.fileName || '';
    els.contextFile.title = context.filePath || context.fileName || '';
    els.kindBadge.hidden = false;
    els.kindBadge.textContent = context.kindLabel;
    els.contextFooter.hidden = false;
    els.codeScroll.hidden = false;
    els.contextLock.classList.toggle('is-active', context.locked);
    els.contextLock.title = context.locked ? 'Context 已锁定' : '锁定 Context';
    els.contextLock.setAttribute('aria-pressed', String(context.locked));
    els.contextBack.disabled = !context.canGoBack;
    els.contextForward.disabled = !context.canGoForward;
    els.contextSummary.textContent = `${context.kindLabel} · ${VIEW_LABEL[context.activeView] || '定义'}`;
    els.codeTable.classList.toggle('hide-line-numbers', context.showLineNumbers === false);

    const matchCount = context.matches.length;
    els.matchNav.hidden = matchCount <= 1;
    els.matchLabel.textContent = `${context.activeMatch + 1} / ${matchCount}`;
    els.matchPrev.disabled = context.activeMatch <= 0;
    els.matchNext.disabled = context.activeMatch >= matchCount - 1;

    const available = new Set(context.availableViews);
    for (const [view, button] of [
      ['definition', els.viewDefinition],
      ['declaration', els.viewDeclaration],
      ['type', els.viewType],
    ]) {
      button.disabled = !available.has(view);
      button.classList.toggle('is-active', context.activeView === view);
      button.hidden = view !== 'definition' && !available.has(view);
    }
    els.typeName.hidden = !context.typeName;
    els.typeName.textContent = context.typeName ? `类型: ${context.typeName}` : '';

    const notice = contextNoticeText(context);
    els.contextNotice.hidden = !notice;
    els.contextNotice.textContent = notice;

    const snapshot = JSON.stringify([
      context.filePath || context.fileName, context.contentId, context.languageId,
      context.startLine, context.endLine, context.lines.length,
    ]);
    const target = JSON.stringify([
      context.symbolName, context.targetName, context.activeView, context.activeMatch,
      context.targetStartLine, context.targetEndLine, context.targetStartCharacter, context.targetEndCharacter,
    ]);
    const previous = contextWindow;
    const changed = previous?.snapshot !== snapshot;
    // Older hosts have no snapshot ID. Invalidate tokens on a fresh array, but
    // don't move the user's scroll position on every unrelated state update.
    if (changed || (context.contentId == null && previous.context.lines !== context.lines)) {
      contextWindow = {
        snapshot, highlighter: createHighlighter(context.languageId),
        first: 0, end: 0, height: 0, dirty: true,
      };
    }
    contextWindow.context = context;
    if (changed || previous.target !== target || previous.reveal) {
      contextWindow.reveal = true;
      contextWindow.dirty = true;
    }
    contextWindow.target = target;
    if (contextWindow.dirty) {
      paintContext(start);
    }
  }

  function scheduleContextPaint() {
    if (!contextWindow || contextFrame) { return; }
    contextFrame = window.requestAnimationFrame(() => {
      contextFrame = 0;
      paintContext();
    });
  }

  function paintContext(start) {
    const view = contextWindow;
    const scroll = els.codeScroll;
    const table = els.codeTable;
    if (!view || !scroll.clientHeight) { return; }
    const { context, dirty, reveal } = view;
    if (dirty && state.performanceLogging) { start ??= performance.now(); }
    const height = lineMeasure.getBoundingClientRect().height || 20;
    const resized = height !== view.height;
    const count = context.lines.length;
    const viewport = Math.max(1, scroll.clientHeight - els.contextNotice.offsetHeight);
    let top = scroll.scrollTop;
    if (reveal) {
      top = (context.targetStartLine - context.startLine) * height - viewport * 0.28;
    } else if (resized && view.height) {
      top *= height / view.height;
    }
    top = clamp(top, 0, Math.max(0, count * height - viewport));
    const first = Math.max(0, Math.floor(top / height) - overscan);
    const end = Math.min(count, Math.ceil((top + viewport) / height) + overscan);
    if (!dirty && !resized && first === view.first && end === view.end) { return; }

    // Keep the widest encountered row in the scroll range even after it leaves
    // the DOM. A new snapshot or font size gets its own width measurement.
    if (resized) {
      table.style.removeProperty('--si-code-width');
    } else if (scroll.scrollWidth > scroll.clientWidth) {
      table.style.setProperty('--si-code-width', `${scroll.scrollWidth}px`);
    }
    table.style.setProperty('--si-code-before', `${first * height}px`);
    table.style.setProperty('--si-code-after', `${(count - end) * height}px`);
    if (dirty) {
      table.setAttribute('aria-rowcount', String(count));
      table.style.setProperty('--si-line-digits', `${String(context.endLine + 1).length}ch`);
    }
    if (dirty || first >= view.end || end <= view.first) {
      table.innerHTML = contextRows(view, first, end);
    } else {
      // Retain overlapping rows, including any selection in them.
      for (let i = view.first; i < first; i++) { table.firstElementChild.remove(); }
      for (let i = end; i < view.end; i++) { table.lastElementChild.remove(); }
      if (first < view.first) {
        table.insertAdjacentHTML('afterbegin', contextRows(view, first, view.first));
      }
      if (end > view.end) {
        table.insertAdjacentHTML('beforeend', contextRows(view, view.end, end));
      }
    }
    Object.assign(view, { first, end, height, dirty: false, reveal: false });
    if (reveal || resized) { scroll.scrollTop = top; }
    if (reveal) {
      scroll.scrollLeft = 0;
      const hit = table.querySelector('.is-target .symbol-hit');
      if (hit) {
        const bounds = hit.getBoundingClientRect();
        const left = scroll.getBoundingClientRect().left;
        if (bounds.right > left + scroll.clientWidth) {
          scroll.scrollLeft = Math.max(0, bounds.left - left - scroll.clientWidth / 2);
        }
      }
    }
    if (dirty) { reportTiming('context', start, end - first); }
  }

  function contextRows({ context, highlighter }, first, end) {
    const targetName = context.targetName || context.symbolName;
    highlighter.seek(context.lines, first);
    const rows = [];
    for (let index = first; index < end; index++) {
      const item = context.lines[index];
      const isTarget =
        item.line >= context.targetStartLine && item.line <= context.targetEndLine;
      const column = isTarget ? context.targetStartCharacter : 0;
      const marker = isTarget
        ? '<span class="definition-marker" aria-hidden="true"></span>'
        : '';
      let highlighted = highlighter.highlight(item.text) || '&#8203;';
      if (isTarget && targetName) {
        highlighted = highlightSymbolInHtml(highlighted, targetName);
      }
      rows.push(
        `<div class="code-line${isTarget ? ' is-target' : ''}" role="row" aria-rowindex="${index + 1}" data-line="${item.line}" data-column="${column}" title="打开第 ${item.line + 1} 行">` +
          `<span class="line-number">${item.line + 1}</span>` +
          `<span class="code-text">${marker}${highlighted}</span>` +
          '</div>',
      );
    }
    return rows.join('');
  }

  function highlightSymbolInHtml(html, name) {
    if (!html || !name) {
      return html;
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(escaped, 'g');
    const wrap = (text) => text.replace(
      pattern,
      (match) => `<span class="symbol-hit">${match}</span>`,
    );
    let result = '';
    let lastIndex = 0;
    const tags = /<[^>]*>/g;
    let tag;
    while ((tag = tags.exec(html)) !== null) {
      result += wrap(html.slice(lastIndex, tag.index));
      result += tag[0];
      lastIndex = tags.lastIndex;
    }
    result += wrap(html.slice(lastIndex));
    return result;
  }

  function contextNoticeText(context) {
    if (context.truncatedTop && context.truncatedBottom) {
      return `显示第 ${context.startLine + 1}–${context.endLine + 1} 行（上下方已省略）`;
    }
    if (context.truncatedTop) {
      return `上方已省略 · 从第 ${context.startLine + 1} 行开始`;
    }
    if (context.truncatedBottom) {
      return `下方已省略 · 显示到第 ${context.endLine + 1} 行 / 共 ${context.totalLines} 行`;
    }
    return '';
  }

  /* ------------------------------------------------------------- relation */

  function createTile(tabId) {
    const tile = $('relation-tile').content.firstElementChild.cloneNode(true);
    tile.dataset.tabId = tabId;
    const activate = (event) => {
      // Toolbar actions target this tile without switching the editor follower.
      if (event.target.closest('.tile-lock, .relation-refresh')) { return; }
      if (state.relation?.activeTabId !== tabId) {
        post({ type: 'selectRelationTab', tabId });
      }
    };
    // Select before forwarding a node action: "root" and child IDs repeat in each graph.
    tile.addEventListener('click', activate, true);
    tile.addEventListener('contextmenu', activate, true);
    tile.addEventListener('keydown', activate, true);
    tile.querySelector('.tile-lock').addEventListener('click', () => {
      post({ type: 'toggleLock', pane: 'relation', fromTab: tabId });
    });
    tile.querySelector('.relation-refresh').addEventListener('click', () => {
      post({ type: 'refresh', pane: 'relation', fromTab: tabId });
    });
    tile.querySelector('.tile-max').addEventListener('click', () => post({ type: 'maximize', tabId }));
    $('relation-grid').appendChild(tile);
    return createRelationGraph(tile, tabId, {
      escapeAttr, escapeHtml, send: post, closeNodeMenu,
      openNodeMenu(node, x, y) {
        menuTabId = tabId;
        openNodeMenu(node, x, y);
      },
    });
  }

  function renderRefresh(button, view) {
    button.disabled = Boolean(view.refreshing);
    button.setAttribute('aria-busy', String(button.disabled));
    button.title = view.locked
      ? '用代码区新选中、光标所在或悬停的符号更新此图，保持锁定；无有效符号时重查原图'
      : `刷新 ${view.rootName} 的关系图 · 保存代码后自动刷新`;
    button.setAttribute('aria-label', button.title);
  }

  function renderGrid(relation) {
    const grid = $('relation-grid');
    let renderedNodes = 0;
    const mode = state.maximized || relation.tabs.length === 1 ? 'single' : state.arrangement;
    grid.dataset.arrange = mode;
    els.relationLock.hidden = els.relationRefreshButton.hidden = mode !== 'single';
    renderRefresh(els.relationRefreshButton, relation);
    grid.style.setProperty('--tile-count', String(relation.tabs.length));
    for (const button of document.querySelectorAll('[data-arrange]')) {
      const selected = button.dataset.arrange === mode && !state.maximized;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    const maximize = $('maximize-relation');
    maximize.textContent = state.maximized ? '还原' : '⛶';
    maximize.title = state.maximized ? '还原原来的排列' : '最大化当前视图';
    maximize.setAttribute('aria-label', maximize.title);
    const visible = new Map([relation, ...(state.otherRelations ?? [])].map(view => [view.activeTabId, view]));
    for (const [id, graph] of graphs) {
      if (!relation.tabs.some(tab => tab.id === id)) {
        graph.dispose();
        graphs.delete(id);
      } else {
        graph.tile.hidden = !visible.has(id);
      }
    }
    if (menuTabId && menuTabId !== relation.activeTabId) { closeNodeMenu(); }
    relation.tabs.forEach((tab, index) => {
      const view = visible.get(tab.id);
      if (!view) { return; }
      if (!graphs.has(tab.id)) { graphs.set(tab.id, createTile(tab.id)); }
      const graph = graphs.get(tab.id);
      const tile = graph.tile;
      tile.style.order = String(index);
      tile.classList.toggle('is-active', tab.active);
      const name = tile.querySelector('.tile-name');
      name.textContent = tab.label;
      name.title = `${tab.label} · ${view.depth} 层 · ${countSummary(view)}`;
      const lock = tile.querySelector('.tile-lock');
      lock.textContent = tab.locked ? '🔒' : '🔓';
      lock.title = tab.locked ? '解锁此视图，恢复自动刷新' : '锁定此视图，仅手动刷新';
      lock.setAttribute('aria-label', lock.title);
      lock.setAttribute('aria-pressed', String(tab.locked));
      renderRefresh(tile.querySelector('.relation-refresh'), view);
      // The graph replaces the tree's children only when its fingerprint changes.
      const tree = state.performanceLogging && tile.querySelector('.tree');
      const before = tree && tree.firstElementChild;
      graph.update(view);
      if (tree && before !== tree.firstElementChild) { renderedNodes += view.totalNodes; }
    });
    return renderedNodes;
  }

  function renderRelationTabs(relation) {
    const tabs = relation.tabs || [];
    const changed = els.relationTabList.querySelector('.is-active')?.dataset.tabId !== relation.activeTabId;
    const html = tabs.map((tab) => (
      `<button class="relation-tab${tab.active ? ' is-active' : ''}" type="button" role="tab" aria-selected="${tab.active}" data-tab-id="${escapeAttr(tab.id)}" title="${escapeAttr(tab.label)}">` +
        (tab.locked ? '<span aria-label="已锁定" title="已锁定">🔒</span>' : '') +
        `<span class="relation-tab-label">${escapeHtml(tab.label)}</span>` +
        (tabs.length > 1
          ? `<span class="relation-tab-close" data-close-tab="${escapeAttr(tab.id)}" title="关闭此视图">×</span>`
          : '') +
      '</button>'
    )).join('');
    if (els.relationTabList.dataset.html !== html) {
      els.relationTabList.innerHTML = html;
      els.relationTabList.dataset.html = html;
    }
    if (changed) {
      els.relationTabList.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    els.newRelationTab.disabled = tabs.length >= 6;
  }

  function renderRelation(relation) {
    renderRelationTabs(relation);
    els.relationTitle.textContent = relation.rootName;
    els.relationTitle.title = relation.rootName;
    els.relationKindBadge.hidden = false;
    els.relationKindBadge.textContent = relation.rootKindLabel;
    els.relationLock.classList.toggle('is-active', relation.locked);
    els.relationLock.title = relation.locked ? 'Relation 已锁定' : '锁定 Relation';
    els.relationLock.setAttribute('aria-pressed', String(relation.locked));
    els.relationBack.disabled = !relation.canGoBack;
    els.relationForward.disabled = !relation.canGoForward;
    els.depthValue.textContent = String(relation.depth);
    els.depthMinus.disabled = relation.depth <= 1;
    els.depthPlus.disabled = relation.depth >= relation.maxDepth;
    els.relationCounts.textContent = countSummary(relation);
    els.relationSummary.textContent = countSummary(relation);

    for (const [value, button] of [
      ['horizontal', els.layoutHorizontal],
      ['vertical', els.layoutVertical],
      ['outline', els.layoutOutline],
    ]) {
      button.classList.toggle('is-active', relation.layout === value);
      button.setAttribute('aria-pressed', String(relation.layout === value));
    }

    const options = relation.availableModes
      .map((option) => `<option value="${escapeAttr(option.value)}"${option.value === relation.mode ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
      .join('');
    if (els.relationMode.dataset.options !== options) {
      els.relationMode.innerHTML = options;
      els.relationMode.dataset.options = options;
    }
    els.relationMode.disabled = relation.availableModes.length <= 1;

    renderWarnings(relation.warnings);
    els.relationFooter.hidden = false;
    return renderGrid(relation);
  }

  function countSummary(relation) {
    if (relation.mode === 'both') {
      return `调用者 ${relation.counts.callers} · 被调用 ${relation.counts.callees} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'callees') {
      return `被调用 ${relation.counts.callees} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'contains') {
      return `成员 ${relation.counts.members} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'instances') {
      return `变量实例 ${relation.counts.instances || 0} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'memberAccess') {
      return `成员访问 ${relation.counts.members} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'declarations') {
      return `声明/定义 ${relation.counts.declarations || 0} · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'type') {
      return `类型关系 · 节点 ${relation.totalNodes}`;
    }
    if (relation.mode === 'callers') {
      return `调用者 ${relation.counts.callers} · 节点 ${relation.totalNodes}`;
    }
    return `引用 ${relation.counts.references} · 节点 ${relation.totalNodes}`;
  }

  function renderWarnings(warnings) {
    if (!warnings || warnings.length === 0) {
      els.relationWarnings.hidden = true;
      els.relationWarnings.innerHTML = '';
      return;
    }
    els.relationWarnings.hidden = false;
    els.relationWarnings.innerHTML =
      `<details class="warnings"><summary>⚠ ${warnings.length} 条提示</summary><ul>${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul></details>`;
  }

  /* ------------------------------------------------------------- context menu */

  function openNodeMenu(node, clientX, clientY) {
    menuNodeId = node.id;
    els.nodeMenuTitle.textContent = node.name;
    const items = [];
    const add = (action, label, icon = '') => {
      items.push(`<button class="menu-item" type="button" data-menu-action="${action}" role="menuitem">${icon ? `<span class="menu-icon">${icon}</span>` : ''}<span>${label}</span></button>`);
    };
    const addExpand = (levels, label) => {
      items.push(`<button class="menu-item" type="button" data-menu-expand="${levels}" role="menuitem"><span class="menu-icon">+</span><span>${label}</span></button>`);
    };
    const kind = node.kindLabel || '';
    const hasSymbol = node.hasSymbol !== false;
    if (hasSymbol) {
      if (node.isFunction) {
        add('showCallers', '查看调用者', '←');
        add('showCallees', '查看被调用', '→');
        add('showReferences', '查看引用', '↗');
        add('showDeclarations', '查看声明/定义', '◇');
      } else if (kind.indexOf('宏') >= 0) {
        add('showReferences', '查看宏引用', '↗');
        add('showDeclarations', '查看宏定义', '◇');
      } else if (kind.indexOf('汇编标签') >= 0) {
        add('showCallers', '查看调用者', '←');
        add('showCallees', '查看被调用', '→');
        add('showReferences', '查看引用', '↗');
      } else if (node.isContainer) {
        add('showContains', '查看成员', '≡');
        if (kind.indexOf('枚举') < 0) {
          add('showInstances', '查看变量实例', 'v');
        }
        add('showDerived', '查看类型别名', '↳');
        add('showReferences', '查看引用', '↗');
        add('showDeclarations', '查看声明/定义', '◇');
      } else if (kind.indexOf('别名') >= 0) {
        add('showType', '查看目标类型', 'T');
        add('showContains', '查看成员', '≡');
        add('showInstances', '查看变量实例', 'v');
        add('showReferences', '查看引用', '↗');
      } else if (node.isVariable) {
        add('showReferences', '查看引用', '↗');
        add('showType', '查看类型', 'T');
        add('showMemberAccess', '查看成员访问', '.');
        add('showContains', '查看类型成员', '≡');
        add('showDeclarations', '查看声明/定义', '◇');
      } else {
        add('showReferences', '查看引用', '↗');
      }
      if (node.id !== 'root') {
        items.push('<div class="menu-separator"></div>');
        add('setRoot', '设为根节点', '◆');
        add('revealInContext', '在 Context 中查看', '▤');
      }
      if (node.expandable || node.children.length > 0) {
        items.push('<div class="menu-separator"></div>');
        addExpand(1, '展开一层');
        addExpand(2, '展开两层');
        addExpand(3, '展开三层');
      }
    }
    items.push('<div class="menu-separator"></div>');
    add('open', '打开定义', '↗');
    add('copy', '复制名称', '⧉');

    els.nodeMenuItems.innerHTML = items.join('');
    els.nodeMenu.hidden = false;
    const rect = els.nodeMenu.getBoundingClientRect();
    const x = Math.min(clientX, window.innerWidth - rect.width - 8);
    const y = Math.min(clientY, window.innerHeight - rect.height - 8);
    els.nodeMenu.style.left = `${Math.max(8, x)}px`;
    els.nodeMenu.style.top = `${Math.max(8, y)}px`;
  }

  function closeNodeMenu() {
    els.nodeMenu.hidden = true;
    menuNodeId = '';
    menuTabId = '';
  }

  /* ------------------------------------------------------------- syntax */

  const KEYWORDS = new Set([
    'abstract', 'alignas', 'alignof', 'and', 'as', 'asm', 'assert', 'async', 'auto', 'await',
    'bool', 'break', 'case', 'catch', 'char', 'char16_t', 'char32_t', 'class', 'concept',
    'const', 'consteval', 'constexpr', 'constinit', 'const_cast', 'continue', 'co_await',
    'co_return', 'co_yield', 'decltype', 'def', 'default', 'defer', 'del', 'delete', 'do',
    'double', 'dynamic_cast', 'elif', 'else', 'enum', 'except', 'explicit', 'export', 'extends',
    'extern', 'false', 'final', 'finally', 'float', 'for', 'from', 'friend', 'func', 'function',
    'go', 'goto', 'if', 'impl', 'implements', 'import', 'in', 'inline', 'instanceof', 'int',
    'interface', 'is', 'lambda', 'let', 'long', 'loop', 'match', 'module', 'move', 'mutable',
    'namespace', 'new', 'noexcept', 'not', 'nullptr', 'of', 'operator', 'or', 'override',
    'package', 'pass', 'private', 'protected', 'protocol', 'public', 'raise', 'readonly',
    'register', 'reinterpret_cast', 'require', 'return', 'sealed', 'short', 'signed', 'sizeof',
    'static', 'static_assert', 'static_cast', 'struct', 'super', 'switch', 'synchronized',
    'template', 'this', 'throw', 'throws', 'trait', 'transient', 'true', 'try', 'typealias',
    'typedef', 'typename', 'typeof', 'union', 'unsigned', 'unsafe', 'use', 'using', 'var',
    'virtual', 'void', 'volatile', 'where', 'while', 'with', 'yield',
  ]);
  const TYPES = new Set([
    'bool', 'boolean', 'byte', 'char', 'char8_t', 'char16_t', 'char32_t', 'double', 'float',
    'int', 'int8_t', 'int16_t', 'int32_t', 'int64_t', 'long', 'short', 'signed', 'size_t',
    'ssize_t', 'string', 'String', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', 'uint',
    'unsigned', 'void', 'wchar_t', 'UINT8', 'UINT16', 'UINT32', 'UINT64', 'INT8', 'INT16',
    'INT32', 'INT64', 'BOOL', 'BYTE', 'WORD', 'DWORD', 'HANDLE', 'std', 'auto',
  ]);
  const CONSTANTS = new Set([
    'true', 'false', 'null', 'NULL', 'undefined', 'None', 'True', 'False', 'nullptr',
    'TRUE', 'FALSE', 'NaN', 'Infinity',
  ]);

  function createHighlighter(languageId) {
    const language = String(languageId || '').toLowerCase();
    const python = language === 'python';
    const cLike = /^(c|cpp|cuda-cpp|objective-c|objective-cpp|javascript|typescript|javascriptreact|typescriptreact|java|csharp|go|rust|swift|kotlin|php|scala|dart|json|jsonc)$/.test(language);
    let inBlockComment = false;
    let tripleQuote = '';
    const stride = 128;
    const checkpoints = [''];
    const tokens = python ? /#|"""|'''|["']/g : /\/\/|\/\*|["'`]/g;

    // Only look for multiline delimiters before the requested window. Retain
    // one lexical state per block, not HTML or a token array for each line.
    function seek(lines, first) {
      if (!python && !cLike) { return; }
      const block = Math.min(Math.floor(first / stride), checkpoints.length - 1);
      let delimiter = checkpoints[block];
      for (let i = block * stride; i < first; i++) {
        delimiter = scan(lines[i].text, delimiter);
        if ((i + 1) % stride === 0) { checkpoints[(i + 1) / stride] = delimiter; }
      }
      inBlockComment = delimiter === '*/';
      tripleQuote = python ? delimiter : '';
    }

    function scan(text, delimiter) {
      if (!delimiter && (python ? !text.includes('"""') && !text.includes("'''") : !text.includes('/*'))) {
        return '';
      }
      let index = 0;
      while (index < text.length) {
        if (delimiter) {
          const close = text.indexOf(delimiter, index);
          if (close < 0) { return delimiter; }
          index = close + delimiter.length;
          delimiter = '';
        }
        tokens.lastIndex = index;
        const match = tokens.exec(text);
        if (!match || match[0] === '//' || match[0] === '#') { return ''; }
        if (match[0].length === 1) {
          index = quotedEnd(text, match.index);
        } else {
          delimiter = python ? match[0] : '*/';
          index = tokens.lastIndex;
        }
      }
      return delimiter;
    }

    function quotedEnd(text, start) {
      for (let i = start + 1; i < text.length; i++) {
        if (text[i] === '\\') { i++; }
        else if (text[i] === text[start]) { return i + 1; }
      }
      return text.length;
    }

    return { seek, highlight };

    function highlight(line) {
      if (!line) {
        return '';
      }
      if (python) {
        return highlightPython(line);
      }
      if (cLike) {
        return highlightCLike(line);
      }
      return escapeHtml(line);

      function highlightCLike(text) {
        const trimmed = text.trimStart();
        if (!inBlockComment && trimmed.startsWith('#')) {
          inBlockComment = scan(text, '') === '*/';
          return `<span class="tok-preprocessor">${escapeHtml(text)}</span>`;
        }
        const out = [];
        let index = 0;
        while (index < text.length) {
          if (inBlockComment) {
            const close = text.indexOf('*/', index);
            if (close < 0) {
              out.push(`<span class="tok-comment">${escapeHtml(text.slice(index))}</span>`);
              return out.join('');
            }
            out.push(`<span class="tok-comment">${escapeHtml(text.slice(index, close + 2))}</span>`);
            index = close + 2;
            inBlockComment = false;
            continue;
          }
          const char = text[index];
          const next = text[index + 1];
          if (char === '/' && next === '/') {
            out.push(`<span class="tok-comment">${escapeHtml(text.slice(index))}</span>`);
            break;
          }
          if (char === '/' && next === '*') {
            inBlockComment = true;
            const close = text.indexOf('*/', index + 2);
            if (close < 0) {
              out.push(`<span class="tok-comment">${escapeHtml(text.slice(index))}</span>`);
              return out.join('');
            }
            out.push(`<span class="tok-comment">${escapeHtml(text.slice(index, close + 2))}</span>`);
            index = close + 2;
            inBlockComment = false;
            continue;
          }
          if (char === '"' || char === "'" || char === '`') {
            const cursor = quotedEnd(text, index);
            out.push(`<span class="tok-string">${escapeHtml(text.slice(index, cursor))}</span>`);
            index = cursor;
            continue;
          }
          if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(next || ''))) {
            let cursor = index + 1;
            while (cursor < text.length && /[0-9a-fA-FxXoObB._']/.test(text[cursor])) {
              cursor += 1;
            }
            out.push(`<span class="tok-number">${escapeHtml(text.slice(index, cursor))}</span>`);
            index = cursor;
            continue;
          }
          if (/[A-Za-z_$]/.test(char)) {
            let cursor = index + 1;
            while (cursor < text.length && /[A-Za-z0-9_$]/.test(text[cursor])) {
              cursor += 1;
            }
            const word = text.slice(index, cursor);
            let restIndex = cursor;
            while (restIndex < text.length && /\s/.test(text[restIndex])) {
              restIndex += 1;
            }
            let className = '';
            if (KEYWORDS.has(word)) {
              className = 'tok-keyword';
            } else if (TYPES.has(word)) {
              className = 'tok-type';
            } else if (CONSTANTS.has(word)) {
              className = 'tok-constant';
            } else if (text[restIndex] === '(') {
              className = 'tok-function';
            }
            out.push(className ? `<span class="${className}">${escapeHtml(word)}</span>` : escapeHtml(word));
            index = cursor;
            continue;
          }
          out.push(escapeHtml(char));
          index += 1;
        }
        return out.join('');
      }

      function highlightPython(text) {
        const out = [];
        let index = 0;
        if (tripleQuote) {
          const close = text.indexOf(tripleQuote, index);
          if (close < 0) {
            out.push(`<span class="tok-string">${escapeHtml(text)}</span>`);
            return out.join('');
          }
          out.push(`<span class="tok-string">${escapeHtml(text.slice(index, close + 3))}</span>`);
          index = close + 3;
          tripleQuote = '';
        }
        while (index < text.length) {
          const char = text[index];
          if (char === '#') {
            out.push(`<span class="tok-comment">${escapeHtml(text.slice(index))}</span>`);
            break;
          }
          if (text.startsWith('"""', index) || text.startsWith("'''", index)) {
            tripleQuote = text.slice(index, index + 3);
            const close = text.indexOf(tripleQuote, index + 3);
            if (close < 0) {
              out.push(`<span class="tok-string">${escapeHtml(text.slice(index))}</span>`);
              return out.join('');
            }
            out.push(`<span class="tok-string">${escapeHtml(text.slice(index, close + 3))}</span>`);
            index = close + 3;
            tripleQuote = '';
            continue;
          }
          if (char === '"' || char === "'") {
            const cursor = quotedEnd(text, index);
            out.push(`<span class="tok-string">${escapeHtml(text.slice(index, cursor))}</span>`);
            index = cursor;
            continue;
          }
          if (/[0-9]/.test(char)) {
            let cursor = index + 1;
            while (cursor < text.length && /[0-9a-fA-FxXoObB._]/.test(text[cursor])) {
              cursor += 1;
            }
            out.push(`<span class="tok-number">${escapeHtml(text.slice(index, cursor))}</span>`);
            index = cursor;
            continue;
          }
          if (/[A-Za-z_]/.test(char)) {
            let cursor = index + 1;
            while (cursor < text.length && /[A-Za-z0-9_]/.test(text[cursor])) {
              cursor += 1;
            }
            const word = text.slice(index, cursor);
            let restIndex = cursor;
            while (restIndex < text.length && /\s/.test(text[restIndex])) {
              restIndex += 1;
            }
            let className = '';
            if (KEYWORDS.has(word)) {
              className = 'tok-keyword';
            } else if (CONSTANTS.has(word)) {
              className = 'tok-constant';
            } else if (text[restIndex] === '(') {
              className = 'tok-function';
            }
            out.push(className ? `<span class="${className}">${escapeHtml(word)}</span>` : escapeHtml(word));
            index = cursor;
            continue;
          }
          out.push(escapeHtml(char));
          index += 1;
        }
        return out.join('');
      }
    }
  }

  /* ------------------------------------------------------------- layout */

  function setSplitRatio(ratio) {
    splitRatio = clamp(ratio, 0.28, 0.72);
    els.split.style.setProperty('--si-context-width', `${(splitRatio * 100).toFixed(3)}%`);
    saveUiState();
  }

  function beginResize(event) {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    document.body.classList.add('is-resizing');
    const bounds = els.split.getBoundingClientRect();
    const onMove = (moveEvent) => {
      setSplitRatio((moveEvent.clientX - bounds.left) / bounds.width);
    };
    const onUp = () => {
      document.body.classList.remove('is-resizing');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }

  function focusPane(pane) {
    const targetPane = pane === 'context' ? els.contextPane : els.relationPane;
    targetPane.classList.remove('is-focus-flash');
    void targetPane.offsetWidth;
    targetPane.classList.add('is-focus-flash');
    window.setTimeout(() => targetPane.classList.remove('is-focus-flash'), 900);
    targetPane.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (pane === 'context') {
      els.codeScroll.focus({ preventScroll: true });
    } else {
      const root = $('relation-grid').querySelector('.is-active .root-card');
      if (root) {
        root.focus({ preventScroll: true });
      }
    }
  }

  /* ------------------------------------------------------------- events */

  for (const button of document.querySelectorAll('[data-toggle-pane]')) {
    button.addEventListener('click', () => post({
      type: 'setPaneVisible', pane: button.dataset.togglePane, visible: button.getAttribute('aria-pressed') !== 'true',
    }));
  }
  for (const button of document.querySelectorAll('[data-close-pane]')) {
    button.addEventListener('click', () => post({ type: 'setPaneVisible', pane: button.dataset.closePane, visible: false }));
  }
  for (const button of document.querySelectorAll('[data-detach]')) {
    button.addEventListener('click', () => post({ type: 'detach', pane: button.dataset.detach }));
  }
  $('dock-button').addEventListener('click', () => post({ type: 'dock' }));
  els.indexButton.addEventListener('click', () => post({ type: 'rebuildIndex' }));
  els.settingsButton.addEventListener('click', () => post({ type: 'openSettings' }));
  els.relationRefreshButton.addEventListener('click', () => post({ type: 'refresh', pane: 'relation' }));
  els.newRelationTab.addEventListener('click', () => post({ type: 'newRelationTab' }));
  els.relationTabList.addEventListener('click', (event) => {
    const close = event.target.closest('[data-close-tab]');
    if (close) {
      event.preventDefault();
      event.stopPropagation();
      post({ type: 'closeRelationTab', tabId: close.dataset.closeTab });
      return;
    }
    const tab = event.target.closest('[data-tab-id]');
    if (tab) {
      post({ type: 'selectRelationTab', tabId: tab.dataset.tabId });
    }
  });
  els.followButton.addEventListener('click', () => post({ type: 'toggleFollow' }));
  els.emptyRefresh.addEventListener('click', () => post({ type: 'refresh' }));
  els.emptyFollow.addEventListener('click', () => post({ type: 'toggleFollow' }));
  els.contextLock.addEventListener('click', () => post({ type: 'toggleLock', pane: 'context' }));
  els.relationLock.addEventListener('click', () => post({ type: 'toggleLock', pane: 'relation' }));
  els.contextBack.addEventListener('click', () => post({ type: 'contextHistory', direction: 'back' }));
  els.contextForward.addEventListener('click', () => post({ type: 'contextHistory', direction: 'forward' }));
  els.relationBack.addEventListener('click', () => post({ type: 'relationHistory', direction: 'back' }));
  els.relationForward.addEventListener('click', () => post({ type: 'relationHistory', direction: 'forward' }));
  els.openContextButton.addEventListener('click', () => post({ type: 'openContext' }));
  els.gotoButton.addEventListener('click', () => post({ type: 'openContext' }));
  els.matchPrev.addEventListener('click', () => {
    if (state.context) {
      post({ type: 'selectMatch', index: Math.max(0, state.context.activeMatch - 1) });
    }
  });
  els.matchNext.addEventListener('click', () => {
    if (state.context) {
      post({ type: 'selectMatch', index: Math.min(state.context.matches.length - 1, state.context.activeMatch + 1) });
    }
  });
  els.copyContextButton.addEventListener('click', () => {
    if (state.context) {
      post({ type: 'copyText', text: state.context.symbolName });
      showToast(`已复制 ${state.context.symbolName}`);
    }
  });
  for (const view of ['definition', 'declaration', 'type']) {
    const button = $(`view-${view}`);
    button.addEventListener('click', () => post({ type: 'setContextView', view }));
  }
  els.depthMinus.addEventListener('click', () => {
    if (state.relation) {
      post({ type: 'setDepth', depth: Math.max(1, state.relation.depth - 1) });
    }
  });
  els.depthPlus.addEventListener('click', () => {
    if (state.relation) {
      post({ type: 'setDepth', depth: Math.min(state.relation.maxDepth, state.relation.depth + 1) });
    }
  });
  els.relationMode.addEventListener('change', () => {
    post({ type: 'setMode', mode: els.relationMode.value });
  });
  for (const button of document.querySelectorAll('[data-arrange]')) {
    button.addEventListener('click', () => post({ type: 'arrange', arrangement: button.dataset.arrange }));
  }
  $('maximize-relation').addEventListener('click', () => {
    post({ type: 'maximize', tabId: state.relation.activeTabId });
  });
  els.layoutHorizontal.addEventListener('click', () => post({ type: 'setLayout', layout: 'horizontal' }));
  els.layoutVertical.addEventListener('click', () => post({ type: 'setLayout', layout: 'vertical' }));
  els.layoutOutline.addEventListener('click', () => post({ type: 'setLayout', layout: 'outline' }));
  els.expandAllButton.addEventListener('click', () => graphs.get(state.relation?.activeTabId)?.expandAll());
  els.collapseAllButton.addEventListener('click', () => graphs.get(state.relation?.activeTabId)?.collapseAll());
  els.splitter.addEventListener('pointerdown', beginResize);
  els.splitter.addEventListener('dblclick', () => setSplitRatio(0.49));
  els.splitter.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSplitRatio(splitRatio - 0.02);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSplitRatio(splitRatio + 0.02);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSplitRatio(0.49);
    }
  });

  els.codeScroll.addEventListener('scroll', scheduleContextPaint, { passive: true });
  window.addEventListener('resize', scheduleContextPaint);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(scheduleContextPaint);
    observer.observe(els.codeScroll);
    observer.observe(lineMeasure);
  }
  els.codeTable.addEventListener('click', (event) => {
    const row = event.target.closest('.code-line');
    if (!row) {
      return;
    }
    post({ type: 'openContext', line: Number(row.dataset.line) });
  });

  els.nodeMenu.addEventListener('click', (event) => {
    const button = event.target.closest('[data-menu-action], [data-menu-expand]');
    if (!button) {
      return;
    }
    if (!menuNodeId) {
      return;
    }
    graphs.get(menuTabId)?.menuAction(button, menuNodeId);
    closeNodeMenu();
  });

  document.addEventListener('click', (event) => {
    if (!els.nodeMenu.hidden && !event.target.closest('#node-menu')) {
      closeNodeMenu();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeNodeMenu();
      window.getSelection().removeAllRanges();
    }
  });
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'indexStatus') {
      state.indexStatus = message.status;
      renderIndex(message.status);
      return;
    }
    if (message.type === 'state') {
      const next = message.state;
      if (!next) { return; }
      if (next.context && !next.context.lines && next.context.contentId === state.context?.contentId) {
        next.context.lines = state.context?.lines;
      }
      const old = [state.relation, ...(state.otherRelations || [])];
      for (const view of [next.relation, ...(next.otherRelations || [])]) {
        if (!view || view.root) { continue; }
        const previous = old.find(candidate => candidate?.treeId === view.treeId);
        if (!previous) { post({ type: 'ready' }); return; }
        const { root, declaration, left, right } = previous;
        Object.assign(view, { root, declaration, left, right });
      }
      if (next.context && !next.context.lines) { post({ type: 'ready' }); return; }
      document.body.dataset.host = message.display ?? 'both';
      state = next;
      render();
      return;
    }
    if (message.type === 'focusPane') {
      focusPane(message.pane === 'relation' ? 'relation' : 'context');
      return;
    }
  });


  els.codeScroll.tabIndex = -1;
  setSplitRatio(splitRatio);
  render();
  post({ type: 'ready' });
})();
