'use strict';

const assert = require('node:assert/strict');
const vscode = require('vscode');

const SCHEME = 'source-insight-test';
const NAME = 'APP_Model_Set29COutputs';
const SECOND = 'APP_Model_SetPEPsOutputs';

const headerUri = vscode.Uri.parse(`${SCHEME}:/demo/APP_Model.h`);
const sourceUri = vscode.Uri.parse(`${SCHEME}:/demo/APP_Model.c`);
const pepUri = vscode.Uri.parse(`${SCHEME}:/demo/APP_Model_PEP.c`);
const taskUri = vscode.Uri.parse(`${SCHEME}:/demo/APP_Model_Task.c`);

const documents = new Map([
  [
    headerUri.toString(),
    [
      '#ifndef APP_MODEL_H',
      '#define APP_MODEL_H',
      '',
      'void APP_Model_Set29COutputs(void);',
      'void APP_Model_SetPEPsOutputs(void);',
      'void APP_Model_Task10ms(void);',
      '',
      '#endif',
    ].join('\n'),
  ],
  [
    sourceUri.toString(),
    [
      '#include "APP_Model.h"',
      '',
      'static unsigned char s_state = 0u;',
      '',
      'void APP_Model_Set29COutputs(void)',
      '{',
      '    unsigned char temp = s_state;',
      '    s_state = temp;',
      '}',
    ].join('\n'),
  ],
  [
    pepUri.toString(),
    [
      '#include "APP_Model.h"',
      '',
      'void APP_Model_SetPEPsOutputs(void)',
      '{',
      '    APP_Model_Set29COutputs();',
      '}',
    ].join('\n'),
  ],
  [
    taskUri.toString(),
    [
      '#include "APP_Model.h"',
      '',
      'void APP_Model_Task10ms(void)',
      '{',
      '    if (s_enable) {',
      '        APP_Model_Set29COutputs();',
      '    }',
      '}',
    ].join('\n'),
  ],
]);

const callLocations = [
  makeLocation(headerUri, 3, 5, 29),
  makeLocation(pepUri, 4, 4, 28),
  makeLocation(taskUri, 5, 8, 32),
];

function makeLocation(uri, line, startChar, endChar) {
  return new vscode.Location(
    uri,
    new vscode.Range(line, startChar, line, endChar),
  );
}

function makeSymbol(name, uri, startLine, endLine, nameStart, nameEnd) {
  const fullRange = new vscode.Range(
    startLine,
    0,
    endLine,
    startLine === endLine ? Math.max(80, nameEnd + 1) : 1,
  );
  return new vscode.DocumentSymbol(
    name,
    '',
    vscode.SymbolKind.Function,
    fullRange,
    new vscode.Range(startLine, nameStart, startLine, nameEnd),
  );
}

function registerTestLanguageFeatures() {
  const disposables = [];

  disposables.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent(uri) {
        return documents.get(uri.toString()) || '';
      },
    }),
  );

  disposables.push(
    vscode.languages.registerDefinitionProvider(
      { scheme: SCHEME },
      {
        provideDefinition(document, position) {
          const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
          if (range && document.getText(range) === SECOND) {
            return new vscode.Location(pepUri, new vscode.Range(2, 5, 2, 5 + SECOND.length));
          }
          if (!range || document.getText(range) !== NAME) {
            return undefined;
          }
          // Simulate cpptools occasionally answering a definition-site query
          // with the matching header prototype. The extension must still use
          // the current source definition.
          if (document.uri.toString() === sourceUri.toString() && position.line === 4) {
            return new vscode.Location(headerUri, new vscode.Range(3, 5, 3, 29));
          }
          return new vscode.Location(sourceUri, new vscode.Range(4, 5, 4, 29));
        },
      },
    ),
  );

  disposables.push(
    vscode.languages.registerDeclarationProvider(
      { scheme: SCHEME },
      {
        provideDeclaration(document, position) {
          const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
          if (!range || document.getText(range) !== NAME) {
            return undefined;
          }
          return new vscode.Location(headerUri, new vscode.Range(3, 5, 3, 29));
        },
      },
    ),
  );

  disposables.push(
    vscode.languages.registerReferenceProvider(
      { scheme: SCHEME },
      {
        provideReferences(document, position, context) {
          const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
          if (!range || document.getText(range) !== NAME) {
            return [];
          }
          return callLocations;
        },
      },
    ),
  );

  disposables.push(
    vscode.languages.registerDocumentSymbolProvider(
      { scheme: SCHEME },
      {
        provideDocumentSymbols(document) {
          const key = document.uri.toString();
          if (key === sourceUri.toString()) {
            return [makeSymbol(NAME, sourceUri, 4, 8, 5, 29)];
          }
          if (key === pepUri.toString()) {
            return [makeSymbol('APP_Model_SetPEPsOutputs', pepUri, 2, 5, 5, 28)];
          }
          if (key === taskUri.toString()) {
            return [makeSymbol('APP_Model_Task10ms', taskUri, 2, 7, 5, 24)];
          }
          if (key === headerUri.toString()) {
            return [
              makeSymbol(NAME, headerUri, 3, 3, 5, 29),
              makeSymbol('APP_Model_SetPEPsOutputs', headerUri, 4, 4, 5, 28),
              makeSymbol('APP_Model_Task10ms', headerUri, 5, 5, 5, 24),
            ];
          }
          return [];
        },
      },
    ),
  );

  return disposables;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) {
      return value;
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function run() {
  const disposables = registerTestLanguageFeatures();
  try {
    const extension = vscode.extensions.getExtension(
      'onepiece-tools.source-insight-context-relation',
    );
    assert.ok(extension, 'Extension should be discoverable in the test host');
    await extension.activate();

    const commands = await vscode.commands.getCommands(true);
    for (const command of [
      'sourceInsight.open',
      'sourceInsight.refresh',
      'sourceInsight.toggleFollow',
      'sourceInsight.goToDefinition',
      'sourceInsight.clear',
      'sourceInsight.focusContext',
      'sourceInsight.focusRelation',
      'sourceInsight.closeContext',
      'sourceInsight.closeRelation',
      'sourceInsight.relationCallers',
      'sourceInsight.relationCallees',
      'sourceInsight.relationBoth',
      'sourceInsight.increaseDepth',
      'sourceInsight.decreaseDepth',
      'sourceInsight.toggleContextLock',
      'sourceInsight.toggleRelationLock',
      'sourceInsight.openUserGuide',
      'sourceInsight.toggleBookmark',
      'sourceInsight.addBookmark',
      'sourceInsight.removeBookmark',
      'sourceInsight.renameBookmark',
      'sourceInsight.showBookmarks',
      'sourceInsight.toggleHighlight',
      'sourceInsight.clearHighlights',
      'sourceInsight.detach',
      'sourceInsight.detachRelation',
      'sourceInsight.detachContext',
      'sourceInsight.dock',
      'sourceInsight.maximizeRelation',
      'sourceInsight.__getState',
    ]) {
      assert.ok(commands.includes(command), `Command ${command} should be registered`);
    }

    const pepDocument = await vscode.workspace.openTextDocument(pepUri);
    const editor = await vscode.window.showTextDocument(pepDocument, {
      preview: false,
      preserveFocus: false,
    });
    const callLine = pepDocument
      .getText()
      .split('\n')
      .findIndex((line) => line.includes(`${NAME}()`));
    assert.ok(callLine >= 0, 'Call line should exist');
    const callCharacter = pepDocument.lineAt(callLine).text.indexOf(NAME) + 2;
    const position = new vscode.Position(callLine, callCharacter);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position));

    await vscode.commands.executeCommand('sourceInsight.open');

    const payload = await waitFor(
      async () => {
        const current = await vscode.commands.executeCommand('sourceInsight.__getState');
        if (!current || !current.state) {
          return undefined;
        }
        if (current.state.status === 'ready' && current.state.relation) {
          return current;
        }
        return undefined;
      },
      12000,
      'Source Insight analysis',
    );

    const state = payload.state;
    assert.equal(state.context.symbolName, NAME);
    assert.equal(state.context.fileName, 'APP_Model.c', 'Context must expose its source file name');
    assert.equal(state.context.isFunction, true);
    assert.ok(payload.debug, 'Test debug payload should be present');
    assert.equal(payload.debug.name, NAME);
    assert.equal(payload.debug.definition.uri, sourceUri.toString(), 'Definition should be the .c body');
    assert.equal(payload.debug.declaration.uri, headerUri.toString(), 'Declaration should be the .h prototype');
    assert.ok(state.relation, 'Relation should be present');
    assert.equal(state.relation.mode, 'references', 'Functions should default to References like Source Insight');
    assert.ok(state.relation.declaration, 'Function relation must include a declaration node');
    assert.equal(state.relation.declaration.role, 'declaration');
    assert.ok(
      state.relation.right.length >= 2,
      `Expected at least 2 caller nodes, got ${state.relation.right.length}`,
    );
    assert.equal(state.relation.root.role, 'definition');
    assert.equal(state.relation.isFunction, true);
    assert.ok(state.relation.counts.references >= 2, 'References should be classified');
    assert.equal(state.context.targetStartLine, 4);
    assert.ok(state.context.lines.length >= 5, 'Context should include the function body');
    assert.equal(state.context.lines[0].line, 0, 'Context should expose the whole file for free scrolling');

    const referencesByLabel = new Map(
      state.relation.right.map((reference) => [reference.name, reference]),
    );
    assert.ok(referencesByLabel.has('APP_Model_SetPEPsOutputs'));
    assert.ok(referencesByLabel.has('APP_Model_Task10ms'));

    await vscode.commands.executeCommand('sourceInsight.increaseDepth');
    const deeper = await vscode.commands.executeCommand('sourceInsight.__getState');
    assert.equal(deeper.state.relation.depth, 2, 'Depth command should increase relation depth');

    const command = (name, ...args) => vscode.commands.executeCommand(`sourceInsight.${name}`, ...args);
    const snapshot = async () => (await command('__getState')).state;
    const {keybindings, menus} = extension.packageJSON.contributes;
    for (const [id, key] of [['toggleHighlight', 'f8'], ['addBookmark', 'ctrl+m']]) {
      assert.ok(keybindings.some(entry => entry.command === `sourceInsight.${id}` && entry.key === key && entry.when === 'editorTextFocus'));
    }
    for (const id of ['toggleHighlight', 'clearHighlights', 'addBookmark', 'showBookmarks']) {
      assert.ok(menus['editor/context'].some(entry => entry.command === `sourceInsight.${id}`));
    }
    const first = deeper.state.relation.activeTabId;
    await command('toggleRelationLock');
    await command('newRelationWindow');
    const second = (await snapshot()).relation.activeTabId;
    assert.notEqual(first, second);
    assert.equal((await snapshot()).relation.locked, false);
    await command('splitRelationColumns');
    await command('decreaseDepth');
    await command('nextRelationView');

    const code = await vscode.window.showTextDocument(pepDocument, { preview: false });
    const other = new vscode.Position(2, 9);
    code.selection = new vscode.Selection(other, other);
    await command('toggleHighlight');
    await command('toggleBookmark');
    await command('removeBookmark');
    await command('refresh');
    await waitFor(async () => (await snapshot()).relation?.rootName === SECOND, 12000, 'second symbol');
    const columns = await snapshot();
    assert.equal(columns.arrangement, 'columns');
    assert.equal(columns.relation.depth, 1);
    assert.equal(columns.relation.layout, 'vertical');
    assert.equal(columns.otherRelations.length, 1);
    assert.equal(columns.otherRelations[0].rootName, NAME);
    assert.equal(columns.otherRelations[0].locked, true);
    assert.equal(columns.otherRelations[0].depth, 2);
    assert.equal(columns.otherRelations[0].layout, 'horizontal');

    await command('__tileAction', 'refresh', first);
    const retargeted = await snapshot();
    assert.equal(retargeted.otherRelations[0].rootName, SECOND, 'Locked inactive tile reads the new editor symbol');
    assert.equal(retargeted.otherRelations[0].locked, true);
    assert.equal(retargeted.otherRelations[0].depth, 2);
    assert.equal(retargeted.otherRelations[0].layout, 'horizontal');
    assert.deepEqual(retargeted.context, columns.context);
    assert.equal(retargeted.relation.activeTabId, second);
    assert.deepEqual(retargeted.relation.right, columns.relation.right);

    // Moving only the mouse must not switch either graph until the targeted refresh.
    await vscode.commands.executeCommand('vscode.executeHoverProvider', pepUri, position);
    assert.equal((await snapshot()).otherRelations[0].rootName, SECOND);
    assert.ok(code.selection.active.isEqual(other));
    const removedCall = callLocations.pop();
    await command('__tileAction', 'refresh', first);
    const refreshed = await snapshot();
    assert.equal(refreshed.otherRelations[0].rootName, NAME, 'Hover wins over an older caret position');
    assert.ok(code.selection.active.isEqual(other), 'Hover must not move the caret');
    assert.deepEqual(refreshed.relation, columns.relation, 'Refreshing another tile must not activate or modify this one');
    assert.deepEqual(refreshed.context, columns.context);
    assert.equal(refreshed.otherRelations[0].locked, true);
    assert.equal(refreshed.otherRelations[0].right.length, columns.otherRelations[0].right.length - 1);
    callLocations.push(removedCall);
    await command('rebuildIndex');
    await delay(500);
    assert.deepEqual((await snapshot()).otherRelations[0], refreshed.otherRelations[0], 'Locked snapshot must survive reindex');
    await command('__tileAction', 'toggleLock', first);
    await waitFor(async () => (await snapshot()).otherRelations[0].right.length === columns.otherRelations[0].right.length,
      8000, 'unlocked inactive graph catches up');
    assert.equal((await snapshot()).relation.activeTabId, second);
    await command('__tileAction', 'toggleLock', first);
    console.log('Targeted manual refresh, lock across reindex and automatic catch-up OK');

    await command('splitRelationRows');
    await command('selectRelationTab', first);
    await command('maximizeRelation');
    const maximized = await snapshot();
    assert.equal(maximized.maximized, true);
    assert.equal(maximized.otherRelations, undefined);
    assert.equal(maximized.relation.rootName, NAME);
    assert.equal(maximized.relation.locked, true);
    assert.equal(maximized.relation.canGoBack, true);
    await command('focusContext');
    assert.equal((await snapshot()).maximized, false, 'Opening Context exits Relation maximization');
    assert.equal((await snapshot()).arrangement, 'rows');
    assert.equal((await snapshot()).otherRelations[0].rootName, SECOND);
    const beforeClose = await snapshot();
    await command('closeContext');
    assert.deepEqual((await snapshot()).panes, { context: false, relation: true });
    await command('closeRelation');
    assert.deepEqual((await snapshot()).panes, { context: false, relation: false });
    await command('focusContext');
    assert.deepEqual((await snapshot()).panes, { context: true, relation: false });
    await command('focusRelation');
    const reopened = await snapshot();
    assert.deepEqual(reopened.panes, { context: true, relation: true });
    assert.deepEqual(reopened.relation, beforeClose.relation, 'Reopen preserves active graph, history and lock');
    assert.deepEqual(reopened.otherRelations, beforeClose.otherRelations);
    assert.equal(reopened.arrangement, 'rows');
    console.log('Independent close and reopen of docked panes with preserved split graphs OK');
    await command('toggleContextLock');
    const pinnedContext = (await snapshot()).context;
    const source = await vscode.window.showTextDocument(pepDocument, { preview: false });
    source.selection = new vscode.Selection(2, 5, 2, 5 + SECOND.length);
    await delay(400);
    assert.equal((await snapshot()).relation.rootName, NAME, 'Selection alone must not change a locked graph');
    await command('refresh');
    assert.equal((await snapshot()).relation.rootName, SECOND);
    assert.deepEqual((await snapshot()).context, pinnedContext);
    source.selection = new vscode.Selection(1, 0, 1, 0);
    await command('__tileAction', 'refresh', first);
    assert.equal((await snapshot()).relation.rootName, SECOND, 'Whitespace preserves the pinned root');
    source.selection = new vscode.Selection(position, position);
    await command('__tileAction', 'refresh', first);
    assert.equal((await snapshot()).relation.rootName, NAME);
    assert.equal((await snapshot()).relation.locked, true);
    assert.equal((await snapshot()).otherRelations[0].rootName, SECOND);
    assert.deepEqual((await snapshot()).context, pinnedContext);
    await command('toggleContextLock');
    source.selection = new vscode.Selection(other, other);
    console.log('Locked manual refresh: cursor, explicit selection, hover, whitespace and isolated Context OK');
    await command('toggleRelationLock');
    await command('selectRelationTab', second);
    assert.equal((await snapshot()).otherRelations[0].locked, false);
    await command('refresh');
    await command('selectRelationTab', first);
    await delay(450);
    assert.equal((await snapshot()).relation.rootName, NAME);
    assert.equal((await snapshot()).otherRelations[0].rootName, SECOND);
    await command('closeRelationWindow');
    assert.equal((await snapshot()).relation.rootName, SECOND);
    assert.equal((await snapshot()).relation.locked, false);
    await command('singleRelation');
    await command('clearHighlights');
    console.log('Independent trees, locks, layout, maximize/restore and tab close OK');

    const hasFloatingCommand = commands.includes('workbench.action.newEmptyEditorWindow');
    const groupFor = suffix => vscode.window.tabGroups.all.find(group => group.tabs.some(tab =>
      tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(`sourceInsight.floating.${suffix}`)
    ));
    for (const [action, suffix] of [['detach', 'both'], ['detachContext', 'context'], ['detachRelation', 'relation']]) {
      await command(action);
      let previous;
      await waitFor(() => {
        const groups = vscode.window.tabGroups.all.map(g => `${g.viewColumn}: ${g.tabs.map(t => t.label).join(',')}`).join(' | ');
        if (groups !== previous) { console.log(`Groups after ${action}: ${groups}`); previous = groups; }
        const group = groupFor(suffix);
        if (!group) { return false; }
        if (!hasFloatingCommand) { return true; }
        return !group.tabs.some(tab => tab.input instanceof vscode.TabInputText)
          && (suffix !== 'relation' || (groupFor('context') && groupFor('context') !== group));
      }, 8000, `separate editor group for ${suffix}`);
      assert.equal((await snapshot()).relation.rootName, SECOND);
    }
    if (hasFloatingCommand) {
      const groups = ['both', 'context', 'relation'].map(groupFor);
      assert.ok(groups.every(Boolean), 'Opening a pane must not close another floating view');
      assert.equal(new Set(groups.map(group => group.viewColumn)).size, 3);
      await command('detach');
      assert.equal(groupFor('both').viewColumn, groups[0].viewColumn, 'Reopen should focus the existing window');
      console.log('Three independent floating views OK');
      if (process.platform === 'win32' && process.env.SOURCE_INSIGHT_TEST_WINDOWS === '1') {
        const titles = require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
          Add-Type -AssemblyName UIAutomationClient
          $root = [System.Windows.Automation.AutomationElement]::RootElement
          $root.FindAll([System.Windows.Automation.TreeScope]::Children,[System.Windows.Automation.Condition]::TrueCondition) |
            ForEach-Object { if ($_.Current.Name -match 'Source Insight.*fixture') { "$($_.Current.NativeWindowHandle) $($_.Current.Name)" } }
        `], {encoding:'utf8'});
        const handles = titles.trim().split(/\r?\n/).map(title => title.split(' ')[0]);
        assert.equal(new Set(handles).size, 3, titles);
        console.log('Three native Windows handles OK:', handles);
      }
    }
    console.log(`Native new-window command supported: ${hasFloatingCommand}`);
    await command('closeRelation');
    await waitFor(() => !groupFor('relation'), 6000, 'closing just the standalone Relation panel');
    assert.ok(groupFor('context') && groupFor('both'));
    assert.deepEqual((await snapshot()).panes, { context: true, relation: false });
    const contextTab = groupFor('context').tabs.find(tab => tab.input instanceof vscode.TabInputWebview &&
      tab.input.viewType.endsWith('sourceInsight.floating.context'));
    await vscode.window.tabGroups.close(contextTab);
    await waitFor(async () => !(await snapshot()).panes.context, 6000, 'native close hides Context');
    assert.ok(groupFor('both'));
    await command('focusRelation');
    assert.deepEqual((await snapshot()).panes, { context: false, relation: true });
    await command('detachContext');
    await waitFor(() => groupFor('context'), 6000, 'reopening Context as a standalone panel');
    assert.deepEqual((await snapshot()).panes, { context: true, relation: true });
    console.log('Independent floating pane close, native close and reopen OK');
    await command('dock');
    await waitFor(() => !vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
      tab.input instanceof vscode.TabInputWebview && tab.input.viewType.includes('sourceInsight.floating.')
    )), 8000, 'dock all panels');
    console.log('Combined and separate window panels, redocking OK');

    const sourceDocument = await vscode.workspace.openTextDocument(sourceUri);
    const sourceEditor = await vscode.window.showTextDocument(sourceDocument, {
      preview: false,
      preserveFocus: false,
    });
    const sourcePosition = new vscode.Position(4, 7);
    sourceEditor.selection = new vscode.Selection(sourcePosition, sourcePosition);
    sourceEditor.revealRange(new vscode.Range(sourcePosition, sourcePosition));
    await vscode.commands.executeCommand('sourceInsight.open');
    const definitionSiteState = await waitFor(
      async () => {
        const current = await vscode.commands.executeCommand('sourceInsight.__getState');
        return current?.state?.status === 'ready'
          && current.state.context?.symbolName === NAME
          && current.debug?.definition?.uri === sourceUri.toString()
          ? current
          : undefined;
      },
      12000,
      'source definition-site context',
    );
    assert.equal(
      definitionSiteState.state.context.targetStartLine,
      4,
      'Clicking the source definition must show the source definition, not the header prototype',
    );

    // Use the real C index and a save event, not just the synthetic language provider.
    const temp = vscode.Uri.joinPath(vscode.Uri.file(require('node:os').tmpdir()), `si-refresh-${process.pid}-${Date.now()}.c`);
    try {
      await vscode.workspace.fs.writeFile(temp, Buffer.from('void si_probe(void) {}\nvoid si_one(void) {\n  si_probe();\n}\n'));
      const doc = await vscode.workspace.openTextDocument(temp);
      const probe = await vscode.window.showTextDocument(doc, { preview: false });
      probe.selection = new vscode.Selection(1, 7, 1, 7);
      await command('toggleBookmark');
      probe.selection = new vscode.Selection(0, 7, 0, 7);
      await command('addBookmark');
      const picker = await command('__bookmarkPicker', '测试入口');
      assert.equal(picker.adding, true);
      assert.equal(picker.items.length, 2, 'Current line action and another bookmark must appear together');
      await delay(300);
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      const savedList = await waitFor(async () => {
        const state = await command('__bookmarkPicker');
        return state && !state.adding ? state : undefined;
      }, 4000, 'bookmark list after accepting a name');
      assert.equal(savedList.items.length, 2);
      assert.ok(savedList.items.some(label => label.includes('测试入口')));
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      await waitFor(async () => !(await command('__bookmarkPicker')), 4000, 'closing bookmark list');
      await command('addBookmark');
      assert.equal((await command('__bookmarkPicker')).value, '测试入口');
      await command('__bookmarkPicker', '修改入口');
      await delay(300);
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      await waitFor(async () => (await command('__bookmarkPicker'))?.items.some(label => label.includes('修改入口')),
        4000, 'edited bookmark');
      assert.equal((await command('__bookmarkPicker')).items.length, 2);
      await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      await waitFor(async () => !(await command('__bookmarkPicker')), 4000, 'closing edited bookmark list');
      await command('removeBookmark');
      probe.selection = new vscode.Selection(1, 7, 1, 7);
      await command('removeBookmark');
      probe.selection = new vscode.Selection(0, 7, 0, 7);
      console.log('Bookmark picker add, edit, list and editor shortcuts OK');
      await command('open');
      await waitFor(async () => (await snapshot()).relation?.rootName === 'si_probe', 8000, 'C root');
      const original = (await snapshot()).relation.activeTabId;
      await command('newRelationWindow');
      await command('splitRelationRows');
      await command('toggleRelationLock');
      const locked = (await snapshot()).relation;
      assert.deepEqual(locked.right.map(node => node.name), ['si_one']);
      const edit = new vscode.WorkspaceEdit();
      edit.insert(temp, new vscode.Position(4, 0), 'void si_two(void) { si_probe(); }\n');
      assert.ok(await vscode.workspace.applyEdit(edit));
      assert.ok(await doc.save());
      const hasNewCaller = view => view.right.some(node => node.name === 'si_two');
      await waitFor(async () => hasNewCaller((await snapshot()).otherRelations[0]), 8000, 'inactive unlocked tile after save');
      assert.deepEqual((await snapshot()).relation, locked);
      await command('__tileAction', 'refresh', locked.activeTabId);
      assert.ok(hasNewCaller((await snapshot()).relation));
      assert.equal((await snapshot()).relation.locked, true);
      await command('__tileAction', 'toggleLock', original);
      await vscode.commands.executeCommand('vscode.executeHoverProvider', temp, new vscode.Position(4, 7));
      assert.equal((await snapshot()).otherRelations[0].rootName, 'si_probe');
      await command('__tileAction', 'refresh', original);
      const bothLocked = await snapshot();
      assert.equal(bothLocked.otherRelations[0].rootName, 'si_two');
      assert.equal(bothLocked.otherRelations[0].locked, true);
      assert.equal(bothLocked.relation.rootName, 'si_probe');
      assert.equal(bothLocked.relation.locked, true);
      assert.equal(bothLocked.relation.activeTabId, locked.activeTabId);
      await command('closeRelationWindow');
      await command('__tileAction', 'refresh', locked.activeTabId);
      assert.equal((await snapshot()).relation.activeTabId, original, 'Ignore delayed messages for closed tiles');
      console.log('Real C save: automatic inactive refresh and locked manual refresh OK');
    } finally {
      await vscode.workspace.fs.delete(temp);
    }

    await vscode.commands.executeCommand('sourceInsight.clear');
    const cleared = await vscode.commands.executeCommand('sourceInsight.__getState');
    assert.equal(cleared.state.status, 'empty');
    assert.equal(cleared.hasSnapshot, false);

    await command('closeRelation');
    await vscode.window.showTextDocument(sourceDocument, { preview: false, selection: new vscode.Range(sourcePosition, sourcePosition) });
    await command('open');
    await waitFor(async () => (await snapshot()).context?.symbolName === NAME, 8000, 'Context-only analysis');
    assert.equal((await snapshot()).relation, undefined, 'Closed Relation does not build a tree');
    await command('closeContext');
    await command('focusRelation');
    await waitFor(async () => (await snapshot()).relation?.rootName === NAME, 8000, 'Relation-only analysis');
    assert.deepEqual((await snapshot()).panes, { context: false, relation: true });
    await command('focusContext');
    console.log('Single pane analysis after clear OK');

    await vscode.commands.executeCommand('sourceInsight.openUserGuide');
    await delay(300);

    console.log(
      `Integration OK: definition=${payload.debug.definition.uri}, declaration=${payload.debug.declaration.uri}, callers=${state.relation.right.length}, depth=${deeper.state.relation.depth}`,
    );
  } finally {
    for (const disposable of disposables.reverse()) {
      disposable.dispose();
    }
  }
}

exports.run = run;
