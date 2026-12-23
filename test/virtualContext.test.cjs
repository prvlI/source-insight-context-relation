'use strict';

// Standalone: node --test test/virtualContext.test.cjs
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
const { JSDOM } = require('jsdom');

function webview(t) {
  const source = read('src/webview.ts');
  const html = source.slice(source.indexOf('<!DOCTYPE'), source.indexOf('</html>') + 7);
  const { window } = new JSDOM(html.replace(/\$\{[^}]*\}/g, ''), { runScripts: 'outside-only' });
  t.after(() => window.close());
  const messages = [];
  const errors = [];
  const frames = new Map();
  let id = 0;
  window.addEventListener('error', event => errors.push(event.error));
  window.acquireVsCodeApi = () => ({
    getState: () => ({}), setState() {}, postMessage: message => messages.push(message),
  });
  window.requestAnimationFrame = fn => { frames.set(++id, fn); return id; };
  window.cancelAnimationFrame = frame => frames.delete(frame);
  window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollTo = () => {};
  const scroll = window.document.getElementById('code-scroll');
  const table = window.document.getElementById('code-table');
  const size = { height: 200, line: 20, width: 400 };
  Object.defineProperties(scroll, {
    clientHeight: { get: () => size.height }, clientWidth: { value: 400 },
    scrollWidth: { get: () => size.width },
  });
  window.eval(`${read('media/relationGraph.js')}\n${read('media/webview.js')}`);
  window.document.querySelector('.code-line-measure').getBoundingClientRect = () => ({ height: size.line });
  function flush() {
    for (const [key, fn] of [...frames]) { frames.delete(key); fn(); }
    if (errors.length) { throw errors[0]; }
  }
  function send(state, display = 'both') {
    window.dispatchEvent(new window.MessageEvent('message', {
      data: { type: 'state', display, state: { performanceLogging: true, ...state } },
    }));
    flush();
  }
  function queueScroll(top) {
    scroll.scrollTop = top;
    scroll.dispatchEvent(new window.Event('scroll'));
  }
  function resize() {
    window.dispatchEvent(new window.Event('resize'));
    flush();
  }
  return {
    document: window.document, scroll, table, size, messages, send, queueScroll, resize,
    move(top) { queueScroll(top); flush(); },
    row: line => table.querySelector(`[data-line="${line}"]`),
    timings: () => messages.filter(message => message.type === 'renderTiming'),
  };
}

function context(count, target, startLine = 0) {
  return {
    filePath: 'a.c', languageId: 'c', contentId: 'v1', symbolName: 'foo',
    matches: [], availableViews: ['definition'], activeView: 'definition', activeMatch: 0,
    startLine, endLine: startLine + count - 1, targetStartLine: target, targetEndLine: target,
    targetStartCharacter: 4,
    lines: Array.from({ length: count }, (_, i) => ({ line: startLine + i, text: 'int foo(void);' })),
  };
}

test('bounds DOM and text access, retains overlapping rows, scrolls and jumps by document line', t => {
  const ui = webview(t);
  const data = context(100000, 10);
  let reads = 0;
  data.lines = new Proxy(data.lines, {
    get(lines, key) { if (key !== 'length') { reads++; } return lines[key]; },
  });
  ui.send({ context: data });
  assert.ok(reads < 60);
  assert.equal(ui.table.getAttribute('aria-rowcount'), '100000');
  const hit = ui.row(10).querySelector('.symbol-hit');
  assert.equal(hit.textContent, 'foo');
  assert.equal(ui.timings()[0].rows, ui.table.childElementCount);
  assert.equal(ui.timings()[0].stage, 'context');
  assert.ok(ui.timings()[0].ms >= 0);
  ui.size.width = 1800;
  ui.scroll.scrollLeft = 500;
  ui.move(200);
  assert.equal(ui.row(10).querySelector('.symbol-hit'), hit);
  ui.move(1999800);
  assert.ok(ui.table.childElementCount <= 35);
  assert.equal(ui.table.lastElementChild.dataset.line, '99999');
  assert.equal(ui.table.style.getPropertyValue('--si-code-width'), '1800px');
  assert.equal(ui.scroll.scrollLeft, 500);
  ui.row(99999).querySelector('.tok-keyword').click();
  assert.equal(ui.messages.at(-1).type, 'openContext');
  assert.equal(ui.messages.at(-1).line, 99999);
  reads = 0;
  ui.send({ context: { ...data, locked: true, lines: undefined } });
  assert.equal(reads, 0);
  assert.equal(ui.scroll.scrollTop, 1999800);
  ui.move(1000000);
  ui.move(999960);
  assert.ok(reads < 350);
  assert.equal(ui.timings().length, 1);
  ui.size.line = 24.5;
  ui.size.height = 600;
  ui.resize();
  assert.equal(ui.scroll.scrollTop, 49998 * 24.5);
  assert.ok(ui.row(49998) && ui.row(50022));
  assert.ok(ui.table.childElementCount <= 50);
  assert.equal(ui.timings().length, 1);
  ui.send({ context: { ...data, targetStartLine: 80000, targetEndLine: 80000 } });
  assert.ok(ui.row(80000).classList.contains('is-target'));
  assert.equal(ui.scroll.scrollLeft, 0);
  assert.ok(reads < 600);
  assert.equal(ui.timings().length, 2);
});

test('restores multiline state across distant jumps and invalidates it on snapshot changes', t => {
  const ui = webview(t);
  const data = context(5000, 4100, 100);
  data.lines[1].text = '"/*" // /*';
  data.lines[300].text = '/*';
  data.lines[4002].text = '*/ int foo(void);';
  ui.size.height = 0;
  ui.send({ context: data });
  assert.equal(ui.timings().length, 0);
  ui.size.height = 200;
  ui.resize();
  assert.ok(ui.row(4100).querySelector('.tok-comment'));
  assert.ok(ui.row(4102).querySelector('.tok-keyword'));
  ui.move(1000);
  assert.ok(ui.row(150).querySelector('.tok-keyword'));
  ui.move(80000);
  assert.ok(ui.row(4100).querySelector('.tok-comment'));
  data.lines[300].text = 'int bar;';
  ui.send({ context: { ...data, contentId: 'v2' } });
  assert.ok(ui.row(4100).querySelector('.tok-keyword'));
  data.lines[300].text = "x = '''";
  ui.send({ context: { ...data, filePath: 'b.py', languageId: 'python' }, performanceLogging: false });
  assert.ok(ui.row(4100).querySelector('.tok-string'));
  assert.equal(ui.timings().length, 2);
  ui.send({});
  assert.equal(ui.table.childElementCount, 0);
});

test('a pending scroll cannot displace a new file or revive its predecessor', t => {
  const ui = webview(t);
  ui.send({ context: context(1000, 850) });
  ui.size.width = 2000;
  ui.move(15000);
  ui.scroll.scrollLeft = 600;
  ui.queueScroll(18000);
  const next = { ...context(1000, 850), filePath: 'b.c', showLineNumbers: false };
  next.lines[850].text = 'void foo() {}';
  ui.size.width = 400;
  ui.send({ context: next });
  assert.equal(ui.scroll.scrollTop, 850 * 20 - 56);
  assert.equal(ui.scroll.scrollLeft, 0);
  assert.equal(ui.table.style.getPropertyValue('--si-code-width'), '');
  assert.equal(ui.row(850).querySelector('.code-text').textContent, 'void foo() {}');
  assert.ok(ui.table.classList.contains('hide-line-numbers'));
  ui.queueScroll(12000);
  ui.send({});
  assert.equal(ui.table.childElementCount, 0);
  assert.equal(ui.timings().length, 2);
});

function relationView(id = '1', name = 'foo') {
  return {
    activeTabId: id, tabs: [{ id, active: true, label: name }],
    rootKey: name, root: { id: 'root', name, children: [] }, left: [], right: [],
    mode: 'both', depth: 1, layout: 'outline', availableModes: [], counts: {}, totalNodes: 1,
  };
}

test('logs only actual relation tree rebuilds and restores compact metadata updates', t => {
  const ui = webview(t);
  const relation = relationView();
  ui.send({ relation: { ...relation, treeId: 1 } });
  const { root, left, right, ...metadata } = relation;
  ui.send({ relation: { ...metadata, treeId: 1, locked: true } });
  assert.equal(ui.messages.filter(m => m.type === 'ready').length, 1);
  ui.send({ relation: { ...relation, treeId: 2, depth: 2 } });
  ui.send({ relation, performanceLogging: false });
  assert.deepEqual(ui.timings().map(m => [m.stage, m.rows]), [['relation', 1], ['relation', 1]]);
});

// Exercise the real host sender and JS receiver without starting VS Code or writing a bundle.
const { outputFiles } = require('esbuild').buildSync({
  entryPoints: [join(__dirname, '..', 'src', 'floatingViews.ts')],
  platform: 'node', bundle: true, external: ['vscode'], write: false,
});
const hostModule = { exports: {} };
require('node:vm').runInNewContext(outputFiles[0].text, {
  module: hostModule, require: id => id === 'vscode' ? {} : require(id),
});
const { FloatingViews } = hostModule.exports;

function connectedView(t, host) {
  const ui = webview(t);
  let payload;
  const target = {
    postMessage(message) {
      payload = message.state;
      // The receiver restores compact references in place; never mutate the host's state.
      ui.send(JSON.parse(JSON.stringify(payload)), message.display);
      return Promise.resolve(true);
    },
  };
  return {
    ...ui,
    show(state, display = 'both') {
      host.sendState(target, state, display);
      return payload;
    },
    reset: () => host.resetState(target),
  };
}

function splitState() {
  const tabs = [{ id: '1', active: true, label: 'foo' }, { id: '2', active: false, label: 'bar' }];
  return {
    panes: { context: true, relation: true }, arrangement: 'columns', maximized: false,
    context: context(30, 5), relation: { ...relationView(), treeId: 1, tabs },
    otherRelations: [{ ...relationView('2', 'bar'), treeId: 2, tabs }],
  };
}

test('separate windows receive only their own snapshots and Context actions follow the active tab', t => {
  const host = new FloatingViews();
  const dock = connectedView(t, host);
  const popup = connectedView(t, host);
  const state = splitState();
  const code = dock.show(state, 'context');
  assert.ok(code.context.lines);
  assert.equal(code.relation, undefined);
  assert.equal(code.otherRelations, undefined);
  dock.document.getElementById('open-context-button').click();
  assert.equal(dock.messages.at(-1).fromTab, '1');

  const graphs = popup.show(state, 'relation');
  assert.equal(graphs.context, undefined);
  assert.ok(graphs.relation.root && graphs.otherRelations[0].root);
  const switched = { ...state, relation: state.otherRelations[0], otherRelations: [state.relation] };
  assert.equal(dock.show(switched, 'context').context.lines, undefined);
  dock.row(5).click();
  assert.equal(dock.messages.at(-1).fromTab, '2');
  const compact = popup.show(switched, 'relation');
  assert.equal(compact.relation.root, undefined);
  assert.equal(compact.otherRelations[0].root, undefined);

  const together = dock.show(state);
  assert.ok(together.relation.root && together.otherRelations[0].root);
  assert.equal(together.context.lines, undefined);
  dock.reset(); // ready
  const fresh = dock.show(state);
  assert.ok(fresh.context.lines && fresh.relation.root && fresh.otherRelations[0].root);
  assert.equal(popup.show(state, 'relation').relation.root, undefined);
  for (const ui of [dock, popup]) {
    assert.equal(ui.messages.filter(m => m.type === 'ready').length, 1);
  }
});

test('a detached or closed dock keeps its controls but forgets all snapshots until redisplay', t => {
  const dock = connectedView(t, new FloatingViews());
  const state = splitState();
  dock.show(state);
  for (const display of ['none', 'both']) {
    const panes = display === 'none' ? state.panes : { context: false, relation: false };
    const hidden = dock.show({ ...state, panes }, display);
    assert.deepEqual(hidden.panes, panes);
    assert.equal(hidden.context, undefined);
    assert.equal(hidden.relation, undefined);
    assert.equal(hidden.otherRelations, undefined);
    assert.equal(dock.document.body.dataset.display, 'none');
    assert.equal(dock.document.getElementById(display === 'none' ? 'detached-note' : 'closed-note').hidden, false);
    assert.equal(dock.table.childElementCount, 0);
    assert.equal(dock.document.querySelectorAll('.relation-tile').length, 0);
    if (display === 'none') {
      dock.document.getElementById('dock-button').click();
      assert.equal(dock.messages.at(-1).type, 'dock');
    } else {
      dock.document.querySelector('[data-toggle-pane="context"]').click();
      assert.equal(dock.messages.at(-1).type, 'setPaneVisible');
      assert.equal(dock.messages.at(-1).visible, true);
    }
    const restored = dock.show(state);
    assert.ok(restored.context.lines && restored.relation.root && restored.otherRelations[0].root);
    assert.ok(dock.row(5));
    assert.equal(dock.document.querySelectorAll('.relation-tile').length, 2);
  }
  assert.equal(dock.messages.filter(m => m.type === 'ready').length, 1);
});

test('closing, maximizing and restoring panes refills only the newly visible snapshots', t => {
  const ui = connectedView(t, new FloatingViews());
  const state = splitState();
  ui.show(state);
  const max = ui.show({ ...state, maximized: true });
  assert.equal(max.context, undefined);
  assert.equal(max.relation.root, undefined);
  assert.equal(max.otherRelations, undefined);
  const restored = ui.show(state);
  assert.ok(restored.context.lines && restored.otherRelations[0].root);
  assert.equal(restored.relation.root, undefined);
  assert.equal(ui.show({ ...state, arrangement: 'single' }).otherRelations, undefined);
  const relation = ui.show({ ...state, panes: { context: false, relation: true } });
  assert.equal(relation.context, undefined);
  assert.ok(relation.otherRelations[0].root);
  const code = ui.show({ ...state, panes: { context: true, relation: false } });
  assert.ok(code.context.lines);
  assert.equal(code.relation, undefined);
  assert.equal(code.otherRelations, undefined);
  const standalone = ui.show({ ...state, maximized: true }, 'context');
  assert.ok(standalone.context && ui.row(5));
  assert.equal(standalone.relation, undefined);
  assert.equal(ui.messages.filter(m => m.type === 'ready').length, 1);
});
