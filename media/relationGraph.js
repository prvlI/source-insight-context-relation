'use strict';

// Each tile owns its own DOM, node IDs, scroll position and expansion state.
function createRelationGraph(tile, tabId, { escapeAttr, escapeHtml, send, openNodeMenu, closeNodeMenu }) {
  const els = {
    graphScroll: tile.querySelector('.graph-scroll'),
    graphStage: tile.querySelector('.graph-stage'),
    connectors: tile.querySelector('.connectors'),
    tree: tile.querySelector('.tree'),
  };
  const post = message => send({ ...message, fromTab: tabId });
  const collapsedNodes = new Set();
  const deferredLoading = new Set();
  let selectedNodeId = '';
  let lastRelationIdentity = '';
  let lastRelationKey = '';
  let layout;
  let current;
  let nodeMap = new Map();
  let connectorFrame = 0;
  let resizeObserver = null;

  function update(relation) {
    current = relation;
    layout = relation.layout;
    const identity = [relation.rootKey, relation.mode, relation.depth].join(':');
    const graph = relation.graph || {};
    els.tree.style.setProperty('--si-tree-gap', `${Number(graph.spacing) || 40}px`);
    els.tree.classList.toggle('no-shadow', graph.shadow === false);

    if (identity !== lastRelationIdentity) {
      lastRelationIdentity = identity;
      collapsedNodes.clear();
      deferredLoading.clear();
      selectedNodeId = '';
      els.graphScroll.scrollTo(0, 0);
    }

    const fingerprint = relationFingerprint(relation);
    if (fingerprint !== lastRelationKey) {
      lastRelationKey = fingerprint;
      nodeMap = new Map();
      nodeMap.set(relation.root.id, relation.root);
      if (relation.declaration) {
        nodeMap.set(relation.declaration.id, relation.declaration);
      }
      for (const node of relation.left) {
        indexNodes(node);
      }
      for (const node of relation.right) {
        indexNodes(node);
      }
      renderRelationTree(relation);
    }
  }

  function relationFingerprint(relation) {
    const parts = [
      layout,
      relation.rootKey,
      relation.graph?.lineStyle,
      relation.graph?.arrows,
      relation.graph?.spacing,
      relation.showLocations,
      relation.mode,
      relation.depth,
      relation.root.id,
      [...collapsedNodes].sort().join(','),
      [...deferredLoading].sort().join(','),
    ];
    const walk = (node) => {
      parts.push(node.id, node.name, node.count || 0, node.children.length, node.locationLabel);
      for (const site of node.sites ?? []) { parts.push(site.line, site.role); }
      for (const child of node.children) {
        walk(child);
      }
    };
    walk(relation.root);
    if (relation.declaration) {
      parts.push(relation.declaration.id);
    }
    for (const node of relation.left) {
      walk(node);
    }
    for (const node of relation.right) {
      walk(node);
    }
    return parts.join('|');
  }

  function indexNodes(node) {
    nodeMap.set(node.id, node);
    for (const child of node.children) {
      indexNodes(child);
    }
  }

  function renderRelationTree(relation) {
    if (layout === 'outline') {
      els.tree.className = 'tree outline-layout';
      els.tree.innerHTML = renderOutline(relation);
    } else if (layout === 'vertical') {
      els.tree.className = 'tree vertical-layout';
      els.tree.innerHTML = renderVertical(relation);
    } else {
      els.tree.className = 'tree horizontal-layout' + (relation.mode === 'both' ? ' is-both' : '');
      els.tree.innerHTML = renderHorizontal(relation);
    }
    els.connectors.hidden = layout === 'outline';
    const graph = current && current.graph;
    els.tree.classList.toggle('no-shadow', Boolean(graph && graph.shadow === false));
    restoreSelection();
    scheduleConnectors();
  }

  function renderHorizontal(relation) {
    const left = relation.mode === 'both'
      ? `<div class="forest-col is-left" data-parent-id="root" data-side="left">${renderForest(relation.left, 'left')}</div>`
      : '';
    const declaration = relation.declaration ? declarationCard(relation.declaration) : '';
    const right = `<div class="forest-col is-right" data-parent-id="root" data-side="right">${declaration}${renderForest(relation.right, 'right')}</div>`;
    return `${left}<div class="root-col">${rootCard(relation.root)}</div>${right}`;
  }

  function renderVertical(relation) {
    const root = `<div class="root-col">${rootCard(relation.root)}</div>`;
    if (relation.mode === 'both') {
      return (
        root +
        '<div class="vertical-sections">' +
          `<section class="vertical-section"><div class="section-heading">调用者 <span>${relation.counts.callers}</span></div>${renderForest(relation.left, 'left')}</section>` +
          `<section class="vertical-section"><div class="section-heading">被调用 <span>${relation.counts.callees}</span></div>${relation.declaration ? declarationCard(relation.declaration) : ''}${renderForest(relation.right, 'right')}</section>` +
        '</div>'
      );
    }
    const declaration = relation.declaration ? declarationCard(relation.declaration) : '';
    return (
      root +
      '<div class="vertical-sections single">' +
        `<section class="vertical-section">${declaration}${renderForest(relation.right, 'right')}${relation.left.length ? renderForest(relation.left, 'left') : ''}</section>` +
      '</div>'
    );
  }

  function renderOutline(relation) {
    const declaration = relation.declaration
      ? outlineRow(relation.declaration, 0, 'declaration-row')
      : '';
    if (relation.mode === 'both') {
      return (
        `<div class="outline-root">${outlineRoot(relation.root)}</div>` +
        `<div class="outline-section-title">调用者</div>${renderOutlineNodes(relation.left, 0)}` +
        `<div class="outline-section-title">被调用</div>${declaration}${renderOutlineNodes(relation.right, 0)}`
      );
    }
    return (
      `<div class="outline-root">${outlineRoot(relation.root)}</div>` +
      declaration +
      renderOutlineNodes(relation.right, 0) +
      renderOutlineNodes(relation.left, 0)
    );
  }

  function renderOutlineNodes(nodes, depth) {
    return nodes.map((node) => {
      const children = collapsedNodes.has(node.id)
        ? ''
        : renderOutlineNodes(node.children, depth + 1);
      return outlineRow(node, depth) + children;
    }).join('');
  }

  function outlineRoot(root) {
    return (
      `<div class="outline-root-row" data-node-id="${escapeAttr(root.id)}" tabindex="0">` +
        '<span class="outline-glyph">◆</span>' +
        `<span class="outline-name">${escapeHtml(root.name)}</span>` +
        `<span class="outline-kind">${escapeHtml(root.kindLabel)}</span>` +
      '</div>'
    );
  }

  function outlineRow(node, depth, extraClass = '') {
    const collapsed = collapsedNodes.has(node.id);
    const hasChildren = node.children.length > 0;
    const chevron = hasChildren || node.expandable
      ? `<button class="outline-chevron${collapsed ? ' is-collapsed' : ''}" data-chevron-id="${escapeAttr(node.id)}" type="button" title="${collapsed ? '展开' : '收起'}">${collapsed ? '▸' : '▾'}</button>`
      : '<span class="outline-chevron-placeholder"></span>';
    const badges = nodeBadges(node);
    const sites = renderNodeSites(node);
    return (
      `<div class="outline-row ${extraClass}${collapsed ? ' is-collapsed' : ''}" style="--outline-depth:${depth}" data-wrap-id="${escapeAttr(node.id)}" data-node-id="${escapeAttr(node.id)}" tabindex="0">` +
        `<span class="outline-indent"></span>${chevron}` +
        `<span class="outline-glyph">${nodeGlyph(node)}</span>` +
        `<span class="outline-name">${escapeHtml(node.name)}</span>` +
        badges +
      '</div>' +
      (sites
        ? `<div class="outline-sites" style="--outline-depth:${depth}">${sites}</div>`
        : '')
    );
  }

  function rootCard(root) {
    const tags = Array.isArray(root.tags)
      ? root.tags
        .filter((tag) => tag !== '声明' && tag !== '定义')
        .map((tag) => `<span class="tag-badge">${escapeHtml(tag)}</span>`)
        .join('')
      : '';
    return (
      `<div class="root-card" data-node-id="${escapeAttr(root.id)}" tabindex="0" role="button" title="${escapeAttr(root.name)}">` +
        '<div class="root-eyebrow"><span class="root-role">定义</span></div>' +
        `<div class="root-name">${nodeGlyph(root)}<span>${escapeHtml(root.name)}</span></div>` +
        `<div class="root-kind">${escapeHtml(root.kindLabel)}${tags ? `<span class="root-tags">${tags}</span>` : ''}</div>` +
      '</div>'
    );
  }

  function declarationCard(node) {
    return (
      `<div class="declaration-card" data-node-id="${escapeAttr(node.id)}" tabindex="0" role="button" title="${escapeAttr(node.name)}">` +
        '<span class="declaration-glyph">◇</span>' +
        `<span class="declaration-name">${escapeHtml(node.name)}</span>` +
        '<span class="mini-badge">声明</span>' +
      '</div>'
    );
  }

  function renderForest(nodes, side) {
    return nodes.map((node) => renderTreeNode(node, side)).join('');
  }

  function renderTreeNode(node, side) {
    const collapsed = collapsedNodes.has(node.id);
    const hasChildren = node.children.length > 0;
    const loading = deferredLoading.has(node.id);
    let chevron = '';
    if (hasChildren || node.expandable) {
      const glyph = loading ? '…' : collapsed ? '▸' : hasChildren ? '▾' : '+';
      chevron = `<button class="chevron${collapsed ? ' is-collapsed' : ''}${loading ? ' is-loading' : ''}" data-chevron-id="${escapeAttr(node.id)}" type="button" title="${collapsed ? '展开' : hasChildren ? '收起' : '展开'}">${glyph}</button>`;
    }
    const children = hasChildren
      ? `<div class="node-children" data-parent-id="${escapeAttr(node.id)}" data-side="${escapeAttr(side)}">${renderForest(node.children, side)}</div>`
      : '';
    return (
      `<div class="tree-node${collapsed ? ' is-collapsed' : ''}" data-wrap-id="${escapeAttr(node.id)}">` +
        `<div class="node-card role-${escapeAttr(node.role)}${node.cycle ? ' is-cycle' : ''}" data-node-id="${escapeAttr(node.id)}" tabindex="0" role="button" title="${escapeAttr(node.name)}">` +
          chevron +
          `<span class="node-glyph">${nodeGlyph(node)}</span>` +
          `<span class="node-main">` +
            `<span class="node-name">${escapeHtml(node.name)}</span>` +
            (node.locationLabel ? `<span class="node-location">${escapeHtml(node.locationLabel)}</span>` : '') +
            renderNodeSites(node) +
          '</span>' +
          nodeBadges(node, true) +
        '</div>' +
        children +
      '</div>'
    );
  }

  function renderNodeSites(node) {
    if (!Array.isArray(node.sites) || node.sites.length === 0) {
      return '';
    }
    const rows = node.sites.map((site, index) => {
      const role = site.role === 'call'
        ? '调用'
        : site.role === 'read'
          ? '读'
          : site.role === 'write'
            ? '写'
            : site.role === 'address'
              ? '取址'
              : '引用';
      return `<button class="node-site role-${escapeAttr(site.role)}" type="button" data-site-node-id="${escapeAttr(node.id)}" data-site-index="${index}" title="在 Context 中查看第 ${site.line} 行">` +
        `<span class="node-site-label">Line</span><span class="node-site-line">${site.line}</span><span class="node-site-role">${role}</span>` +
        '</button>';
    });
    return `<span class="node-sites">${rows.join('')}</span>`;
  }

  function nodeGlyph(node) {
    if (node.role === 'definition') {
      return '◆';
    }
    if (node.role === 'declaration') {
      return '◇';
    }
    if (node.role === 'type') {
      return 'T';
    }
    if (node.role === 'instance') {
      return (node.tags || []).some((tag) => tag.indexOf('指针') >= 0) ? '*' : 'S';
    }
    if (node.role === 'member') {
      return '·';
    }
    const kind = node.kindLabel || '';
    if (kind.indexOf('函数式宏') >= 0 || kind.indexOf('宏') >= 0) {
      return 'M';
    }
    if (kind.indexOf('结构体') >= 0) {
      return 'S';
    }
    if (kind.indexOf('联合体') >= 0) {
      return 'U';
    }
    if (kind.indexOf('枚举') >= 0) {
      return 'E';
    }
    if (kind.indexOf('别名') >= 0) {
      return 't';
    }
    if (kind.indexOf('汇编标签') >= 0) {
      return '@';
    }
    if (node.isFunction) {
      return 'ƒ';
    }
    if (node.isVariable) {
      return (node.tags || []).some((tag) => tag.indexOf('指针') >= 0) ? '*' : 'v';
    }
    return '·';
  }

  function nodeBadges(node, compact = false) {
    const parts = [];
    if (node.count && node.count > 1) {
      parts.push(`<span class="count-badge">×${node.count}</span>`);
    }
    if (node.readCount) {
      parts.push(`<span class="count-badge read">读×${node.readCount}</span>`);
    }
    if (node.writeCount) {
      parts.push(`<span class="count-badge write">写×${node.writeCount}</span>`);
    }
    if (node.cycle) {
      parts.push('<span class="cycle-badge">循环</span>');
    }
    if (!compact && node.role === 'declaration') {
      parts.push('<span class="mini-badge">声明</span>');
    }
    if (Array.isArray(node.tags)) {
      for (const tag of node.tags) {
        if (tag === '声明' || tag === '定义') {
          continue;
        }
        parts.push(`<span class="tag-badge">${escapeHtml(tag)}</span>`);
      }
    }
    if (parts.length === 0) {
      return '';
    }
    return `<span class="node-badges">${parts.join('')}</span>`;
  }

  function restoreSelection() {
    if (!selectedNodeId) {
      return;
    }
    const node = els.tree.querySelector(`[data-node-id="${cssEscape(selectedNodeId)}"]`);
    if (node) {
      node.classList.add('is-selected');
    } else {
      selectedNodeId = '';
    }
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(value);
    }
    return String(value).replace(/["\\]/g, '\\$&');
  }

  /* ------------------------------------------------------------- connectors */

  function scheduleConnectors() {
    window.cancelAnimationFrame(connectorFrame);
    connectorFrame = window.requestAnimationFrame(drawConnectors);
    if (resizeObserver) {
      resizeObserver.disconnect();
    }
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(() => {
        window.cancelAnimationFrame(connectorFrame);
        connectorFrame = window.requestAnimationFrame(drawConnectors);
      });
      resizeObserver.observe(els.tree);
      resizeObserver.observe(els.graphScroll);
    }
  }

  function drawConnectors() {
    if (layout === 'outline' || !tile.getClientRects().length) {
      els.connectors.innerHTML = '';
      return;
    }
    const graph = (current && current.graph) || {};
    const lineStyle = graph.lineStyle || 'elbow';
    const arrows = graph.arrows !== false;
    els.connectors.style.width = '0';
    els.connectors.style.height = '0';
    const stageRect = els.graphStage.getBoundingClientRect();
    const width = Math.max(els.graphStage.scrollWidth, els.graphScroll.clientWidth);
    const height = Math.max(els.graphStage.scrollHeight, els.graphScroll.clientHeight);
    els.connectors.setAttribute('viewBox', `0 0 ${width} ${height}`);
    els.connectors.setAttribute('width', String(width));
    els.connectors.setAttribute('height', String(height));
    els.connectors.style.width = `${width}px`;
    els.connectors.style.height = `${height}px`;
    const parts = [];
    if (arrows) {
      parts.push(
        `<defs><marker id="si-arrow-${tabId}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">` +
          '<path d="M 0 0 L 8 4 L 0 8 Z" fill="currentColor" stroke="none"/>' +
        '</marker></defs>',
      );
    }
    const marker = arrows ? ` marker-end="url(#si-arrow-${tabId})"` : '';

    const wrappers = els.tree.querySelectorAll('[data-parent-id]');
    for (const wrapper of wrappers) {
      const parentId = wrapper.dataset.parentId;
      const parent = els.tree.querySelector(`[data-node-id="${cssEscape(parentId)}"]`);
      if (!parent) {
        continue;
      }
      const side = wrapper.dataset.side || 'right';
      const parentRect = parent.getBoundingClientRect();
      const children = [...wrapper.children].filter((child) =>
        child.classList.contains('tree-node') || child.classList.contains('declaration-card'),
      );
      for (const child of children) {
        if (child.classList.contains('is-collapsed')) {
          continue;
        }
        const card = child.classList.contains('tree-node')
          ? child.querySelector(':scope > .node-card')
          : child;
        if (!card) {
          continue;
        }
        const childRect = card.getBoundingClientRect();
        if (childRect.width === 0 || childRect.height === 0) {
          continue;
        }
        if (layout === 'horizontal') {
          const isLeft = side === 'left';
          const x1 = (isLeft ? parentRect.left : parentRect.right) - stageRect.left;
          const y1 = parentRect.top + parentRect.height / 2 - stageRect.top;
          const x2 = (isLeft ? childRect.right : childRect.left) - stageRect.left;
          const y2 = childRect.top + childRect.height / 2 - stageRect.top;
          const midX = x1 + (isLeft ? -1 : 1) * Math.max(18, Math.min(52, Math.abs(x2 - x1) * 0.45));
          let path;
          if (lineStyle === 'direct') {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          } else if (lineStyle === 'curve') {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${midX.toFixed(1)} ${y1.toFixed(1)}, ${midX.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          } else {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} H ${midX.toFixed(1)} V ${y2.toFixed(1)} H ${x2.toFixed(1)}`;
          }
          parts.push(`<path d="${path}"${marker}/>`);
          if (!arrows) {
            parts.push(`<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="2.2"/>`);
          }
        } else {
          const x1 = parentRect.left + parentRect.width / 2 - stageRect.left;
          const y1 = parentRect.bottom - stageRect.top;
          const x2 = childRect.left - stageRect.left;
          const y2 = childRect.top + childRect.height / 2 - stageRect.top;
          const midY = y1 + Math.max(12, Math.min(34, (y2 - y1) * 0.45));
          let path;
          if (lineStyle === 'direct') {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          } else if (lineStyle === 'curve') {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
          } else {
            path = `M ${x1.toFixed(1)} ${y1.toFixed(1)} V ${midY.toFixed(1)} H ${x2.toFixed(1)} V ${y2.toFixed(1)}`;
          }
          parts.push(`<path d="${path}"${marker}/>`);
          if (!arrows) {
            parts.push(`<circle cx="${x2.toFixed(1)}" cy="${y2.toFixed(1)}" r="2.2"/>`);
          }
        }
      }
    }
    els.connectors.innerHTML = parts.join('');
  }

  els.tree.addEventListener('click', (event) => {
    const site = event.target.closest('[data-site-node-id]');
    if (site) {
      event.preventDefault();
      event.stopPropagation();
      const nodeId = site.dataset.siteNodeId || '';
      const card = site.closest('[data-node-id]');
      if (card) {
        selectedNodeId = nodeId;
        for (const selected of els.tree.querySelectorAll('.is-selected')) {
          selected.classList.remove('is-selected');
        }
        card.classList.add('is-selected');
      }
      post({
        type: 'previewNode',
        nodeId,
        siteIndex: Number(site.dataset.siteIndex || '0'),
      });
      return;
    }
    const chevron = event.target.closest('[data-chevron-id]');
    if (chevron) {
      event.preventDefault();
      event.stopPropagation();
      const id = chevron.dataset.chevronId;
      const node = nodeMap.get(id);
      if (!node) {
        return;
      }
      if (node.children.length === 0 && node.expandable) {
        deferredLoading.add(id);
        post({ type: 'requestExpand', nodeId: id, levels: 1 });
        if (current) {
          update(current);
        }
        return;
      }
      if (collapsedNodes.has(id)) {
        collapsedNodes.delete(id);
      } else {
        collapsedNodes.add(id);
      }
      if (current) {
        update(current);
      }
      return;
    }
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    selectedNodeId = card.dataset.nodeId || '';
    for (const selected of els.tree.querySelectorAll('.is-selected')) {
      selected.classList.remove('is-selected');
    }
    card.classList.add('is-selected');
    if (selectedNodeId !== 'root') {
      post({ type: 'previewNode', nodeId: selectedNodeId });
    }
  });

  els.tree.addEventListener('dblclick', (event) => {
    const site = event.target.closest('[data-site-node-id]');
    if (site) {
      event.preventDefault();
      event.stopPropagation();
      post({
        type: 'openNode',
        nodeId: site.dataset.siteNodeId || '',
        siteIndex: Number(site.dataset.siteIndex || '0'),
      });
      return;
    }
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    post({ type: 'openNode', nodeId: card.dataset.nodeId || '' });
  });

  els.tree.addEventListener('contextmenu', (event) => {
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const node = nodeMap.get(card.dataset.nodeId || '');
    if (!node) {
      return;
    }
    selectedNodeId = node.id;
    for (const selected of els.tree.querySelectorAll('.is-selected')) {
      selected.classList.remove('is-selected');
    }
    card.classList.add('is-selected');
    openNodeMenu(node, event.clientX, event.clientY);
  });

  els.tree.addEventListener('keydown', (event) => {
    const card = event.target.closest('[data-node-id]');
    if (!card) {
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      post({ type: 'openNode', nodeId: card.dataset.nodeId || '' });
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      const node = nodeMap.get(card.dataset.nodeId || '');
      const rect = card.getBoundingClientRect();
      if (node) {
        openNodeMenu(node, rect.left + 12, rect.top + 12);
      }
    }
  });


  function menuAction(button, menuNodeId) {
    if (button.dataset.menuExpand) {
      const node = nodeMap.get(menuNodeId);
      const levels = Number(button.dataset.menuExpand);
      if (node && levels <= 1 && node.children.length > 0) {
        collapsedNodes.delete(menuNodeId);
        if (current) {
          update(current);
        }
      } else {
        collapsedNodes.delete(menuNodeId);
        post({
          type: 'requestExpand',
          nodeId: menuNodeId,
          levels,
        });
        deferredLoading.add(menuNodeId);
      }
    } else {
      post({
        type: 'nodeAction',
        nodeId: menuNodeId,
        action: button.dataset.menuAction,
      });
    }
  }

  els.graphScroll.addEventListener('scroll', closeNodeMenu, { passive: true });
  return {
    tile,
    menuAction,
    update(relation) {
      if (!deferredLoading.size && relation.treeId != null && current?.treeId === relation.treeId &&
          current.layout === relation.layout && current.showLocations === relation.showLocations &&
          JSON.stringify(current.graph) === JSON.stringify(relation.graph)) {
        current = relation;
        return;
      }
      deferredLoading.clear();
      update(relation);
    },
    collapseAll() {
      for (const node of nodeMap.values()) {
        if (node.children.length) { collapsedNodes.add(node.id); }
      }
      update(current);
    },
    expandAll() {
      collapsedNodes.clear();
      post({ type: 'setDepth', depth: current.maxDepth });
    },
    dispose() {
      window.cancelAnimationFrame(connectorFrame);
      resizeObserver?.disconnect();
      tile.remove();
    },
  };
}
