'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const command = name => vscode.commands.executeCommand(`sourceInsight.${name}`);
const status = async () => (await command('__getState')).state.indexStatus;

async function expectStatus(phase, total, percent) {
  const deadline = Date.now() + 12000;
  let actual;
  do {
    actual = await status();
    if (actual.phase === phase && actual.total === total && actual.percent === percent) { return actual; }
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(`Expected ${phase} ${total} ${percent}%, got ${JSON.stringify(actual)}`);
}

exports.run = async () => {
  const root = process.env.SOURCE_INSIGHT_TEMP_WORKSPACE;
  assert.ok(root && path.basename(root).startsWith('si-index-'));
  assert.equal(path.relative(root, vscode.workspace.workspaceFolders[0].uri.fsPath), '');
  const file = name => path.join(root, name);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'core.hooksPath=.git/no-hooks',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args]);
  const src = 'int test_fn(void) { return 1; }\n';
  const big = ' '.repeat(65537);
  await vscode.extensions.getExtension('onepiece-tools.source-insight-context-relation').activate();
  await expectStatus('idle', 0, 0);
  await command('rebuildIndex');
  await expectStatus('empty', 0, 0);
  fs.mkdirSync(file('build'));
  fs.writeFileSync(file('build/ignored.c'), src);
  fs.mkdirSync(file('lvgl/fonts/nested'), { recursive: true });
  fs.writeFileSync(file('lvgl/fonts/nested/data.c'), big);
  fs.writeFileSync(file('lv_font_helvetica_bold_72.c'), big);
  fs.writeFileSync(file('ui.XML'), big);
  fs.writeFileSync(file('test.c'), src);
  fs.writeFileSync(file('large.H'), big);
  assert.equal((await expectStatus('partial', 2, 50)).skipped, 1);
  await command('rebuildIndex');
  await expectStatus('partial', 2, 50);
  fs.writeFileSync(file('large.H'), '');
  await expectStatus('ready', 2, 100);
  fs.renameSync(file('large.H'), file('large.txt'));
  await expectStatus('ready', 1, 100);
  fs.writeFileSync(file('temp.InC'), '');
  await expectStatus('ready', 2, 100);
  fs.unlinkSync(file('temp.InC'));
  await expectStatus('ready', 1, 100);
  console.log('Index scope, empty files, external changes, rename, delete, 50% and 100% OK');
  git('init', '-b', 'main');
  git('add', 'test.c');
  git('commit', '-m', 'small');
  git('checkout', '-b', 'alternate');
  fs.writeFileSync(file('test.c'), big);
  fs.writeFileSync(file('added.asm'), 'start:\n');
  git('add', 'test.c', 'added.asm');
  git('commit', '-m', 'alternate');
  await expectStatus('partial', 2, 50);
  git('checkout', 'main');
  await expectStatus('ready', 1, 100);
  git('checkout', 'alternate');
  await expectStatus('partial', 2, 50);
  git('checkout', 'main');
  await expectStatus('ready', 1, 100);
  console.log('Git branch switches with changed content and file membership OK');
  const doc = await vscode.workspace.openTextDocument(file('test.c'));
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, new vscode.Position(0, 0), '// changed\n');
  assert.ok(await vscode.workspace.applyEdit(edit));
  await expectStatus('pending', 1, 0);
  await expectStatus('ready', 1, 100);
  assert.ok(await doc.save());
  const config = vscode.workspace.getConfiguration('sourceInsight');
  await config.update('enableProjectIndex', false, vscode.ConfigurationTarget.Workspace);
  await expectStatus('disabled', 0, 0);
  await config.update('enableProjectIndex', true, vscode.ConfigurationTarget.Workspace);
  await expectStatus('ready', 1, 100);
  console.log('Dirty editor, save, disable and re-enable OK');

  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(1, 6, 1, 6);
  await command('open');
  async function expectCaller(name, removed) {
    const deadline = Date.now() + 10000;
    do {
      const relation = (await command('__getState')).state.relation;
      const names = relation?.right.map(node => node.name) ?? [];
      if (relation?.rootName === 'test_fn' && (!name || names.includes(name)) && !names.includes(removed)) { return; }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail(`Expected caller ${name}, removed ${removed}`);
  }
  fs.writeFileSync(file('caller.c'), 'int first(void) { return test_fn(); }\n');
  await expectCaller('first');
  fs.writeFileSync(file('caller.c'), 'int second(void) { return test_fn(); }\n');
  await expectCaller('second', 'first');
  fs.unlinkSync(file('caller.c'));
  await expectCaller(undefined, 'second');
  console.log('Real relation graph follows new, changed and deleted callers OK');

  const target = vscode.ConfigurationTarget.Workspace;
  fs.mkdirSync(file('module/test/unit'), { recursive: true });
  fs.mkdirSync(file('module/tests'));
  const ignored = file('module/test/unit/caller.c');
  fs.writeFileSync(ignored, 'int hidden(void) { return test_fn(); }\n');
  fs.writeFileSync(file('module/tests/keep.c'), 'int kept(void) { return test_fn(); }\n');
  await expectStatus('ready', 3, 100);
  await expectCaller('hidden');
  const folder = vscode.Uri.file(file('module/test'));
  await vscode.commands.executeCommand('sourceInsight.excludeDirectory', folder);
  await vscode.commands.executeCommand('sourceInsight.excludeDirectory', folder);
  assert.deepEqual(vscode.workspace.getConfiguration('sourceInsight').get('indexExclude'), ['module/test/**']);
  await expectStatus('ready', 2, 100);
  await expectCaller('kept', 'hidden');
  await config.update('indexExclude', ['**/test/**', '**/*_generated.c'], target);
  await command('rebuildIndex');
  await expectStatus('ready', 2, 100);
  const hiddenDoc = await vscode.workspace.openTextDocument(ignored);
  const hiddenEdit = new vscode.WorkspaceEdit();
  hiddenEdit.insert(hiddenDoc.uri, new vscode.Position(0, 0), '// excluded\n');
  assert.ok(await vscode.workspace.applyEdit(hiddenEdit));
  assert.ok(await hiddenDoc.save());
  fs.writeFileSync(file('extra_generated.c'), big);
  fs.writeFileSync(file('module/test/extra.c'), big);
  fs.writeFileSync(file('trigger.c'), 'int trigger(void) { return test_fn(); }\n');
  await expectCaller('trigger', 'hidden');
  await expectStatus('ready', 3, 100);
  await command('refresh');
  await expectCaller('kept', 'hidden');
  await config.update('indexExclude', [], target);
  assert.equal((await expectStatus('partial', 6, 66.6)).skipped, 2);
  await expectCaller('hidden');
  console.log('Folder selection, recursive glob, open/save, coverage and restoring excluded callers OK');

  const state = async () => (await command('__getState')).state;
  await config.update('performanceLogging', true, target);
  await config.update('maxReferences', 20, target);
  await command('refresh');
  await new Promise(resolve => setTimeout(resolve, 1000));
  const before = await state();
  assert.ok(before.performanceLogging && before.relation.treeId);
  editor.selection = new vscode.Selection(1, 9, 1, 9);
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal((await state()).revision, before.revision, 'motion within the same identifier');
  fs.writeFileSync(file('unrelated.c'), 'void unrelated(void) {}\n');
  await expectStatus('partial', 7, 71.4);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal((await state()).relation.treeId, before.relation.treeId, 'unrelated edit should not refresh graph');
  fs.writeFileSync(file('many.c'), Array.from({ length: 50 }, (_, i) =>
    `int bounded_${i}(void) { return test_fn(); }\n`).join(''));
  await expectStatus('partial', 8, 75);
  await expectCaller('bounded_0');
  assert.equal((await state()).relation.right.length, 20);
  console.log('Font/XML exclusions, cursor deduplication, selective relation refresh and reference limit OK');
  await command('newRelationWindow');
  await command('splitRelationColumns');
  const second = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file('unrelated.c')));
  second.selection = new vscode.Selection(0, 8, 0, 8);
  await command('refresh');
  const waitForGraph = async predicate => {
    const deadline = Date.now() + 8000;
    let snapshot;
    do {
      snapshot = await state();
      if (!snapshot.loading && predicate(snapshot)) { return snapshot; }
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (Date.now() < deadline);
    const graphs = [snapshot.relation, ...(snapshot.otherRelations ?? [])].filter(Boolean);
    assert.fail(`Timed out waiting for ${predicate}; Context=${snapshot.context?.fileName}:${snapshot.context?.targetStartLine}, ` +
      graphs.map(g => `${g.rootName}/${g.mode}: ${g.right.map(n => n.name)} (${g.warnings})`).join(' | '));
  };
  const split = await waitForGraph(s => s.relation.rootName === 'unrelated' && s.otherRelations[0].rootName === 'test_fn');
  fs.unlinkSync(file('many.c'));
  await expectStatus('partial', 7, 71.4);
  const updated = await waitForGraph(s => s.otherRelations[0].right.length < 20);
  assert.notEqual(updated.otherRelations[0].treeId, split.otherRelations[0].treeId);
  assert.equal(updated.relation.treeId, split.relation.treeId);
  console.log('Unrelated active split graph preserved while inactive graph loses callers OK');

  const select = async (name, symbol) => {
    const document = await vscode.workspace.openTextDocument(file(name));
    const active = await vscode.window.showTextDocument(document);
    const offset = document.getText().search(new RegExp(`\\b${symbol}\\b`));
    assert.ok(offset >= 0, `${symbol} in ${name}`);
    const at = document.positionAt(offset + 1);
    active.selection = new vscode.Selection(at, at);
    await command('refresh');
    return waitForGraph(s => s.relation?.rootName === symbol && s.context?.symbolName === symbol);
  };
  const replaceLine = async (document, line, value) => {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, document.lineAt(line).range, value);
    assert.ok(await vscode.workspace.applyEdit(edit));
  };
  const names = graph => graph.right.map(n => n.name);
  const limited = graph => graph.warnings.some(text => text.includes('maxReferences'));
  const calls = prefix => Array.from({ length: 20 }, (_, i) => `int ${prefix}_${i}(void) { return bounded(); }\n`).join('');
  await config.update('excludedSymbols', ['filtered'], target);
  fs.writeFileSync(file('00-declarations.h'), 'int bounded(void);\n'.repeat(20));
  fs.writeFileSync(file('01-pointers.c'), 'int filtered(void) { return bounded(); }\n' +
    Array.from({ length: 20 }, (_, i) => `int (*ptr${i})(void) = &bounded;\n`).join(''));
  fs.writeFileSync(file('a-limited.c'), calls('first'));
  fs.writeFileSync(file('b-limited.c'), calls('second'));
  fs.writeFileSync(file('bounded.c'), 'int bounded(void) { return 1; }\n');
  fs.writeFileSync(file('call-site.c'), 'int use_probe(void) { return probe(); }\n');
  fs.writeFileSync(file('probe.c'), 'int probe(void) { return 1; }\n');
  fs.writeFileSync(file('records.h'), 'struct Record { int value; };\ntypedef struct Record Alias;\ntypedef Alias Another;\n');
  fs.mkdirSync(file('provider'));
  fs.writeFileSync(file('provider/root.cpp'), 'int from_provider(void) { return 0; }\n');
  fs.writeFileSync(file('provider/decls.hpp'), 'int from_provider(void);\n'.repeat(20));
  fs.writeFileSync(file('provider/used.cpp'), 'int cpp_user(void) {\n  return from_provider();\n}\n');
  fs.writeFileSync(file('provider/oversized.c'), `int large_before(void) {\n  return from_provider();\n}\n/*${big}*/\n`);
  await command('rebuildIndex');
  await command('clear');
  const all = await select('bounded.c', 'bounded');
  assert.ok(limited(all.relation));
  assert.equal(all.relation.right.flatMap(n => n.sites).length, 20);
  assert.ok(!names(all.relation).includes('filtered'));
  await command('relationCallers');
  const callers = (await state()).relation;
  assert.ok(limited(callers));
  assert.deepEqual(names(callers).sort(), Array.from({ length: 20 }, (_, i) => `first_${i}`).sort());
  fs.appendFileSync(file('a-limited.c'), '// comment only\n');
  const stable = await waitForGraph(s => s.relation.treeId !== callers.treeId);
  assert.deepEqual(names(stable.relation), names(callers));
  assert.ok(limited(stable.relation));
  fs.unlinkSync(file('b-limited.c'));
  const exact = await waitForGraph(s => !limited(s.relation));
  assert.deepEqual(names(exact.relation), names(callers));
  console.log('Stable capped references, declarations, addresses, excluded callers and exact-limit warnings OK');

  const initial = await select('call-site.c', 'probe');
  assert.equal(initial.context.fileName, 'probe.c');
  assert.equal(initial.context.targetStartLine, 0);
  const definition = await vscode.workspace.openTextDocument(file('probe.c'));
  await replaceLine(definition, 0, '// new line\nint probe(void) { return 2; }');
  const changed = await waitForGraph(s => s.relation.treeId !== initial.relation.treeId && s.context.targetStartLine === 1);
  assert.match(changed.context.lines[1].text, /return 2/);
  assert.notEqual(changed.context.contentId, initial.context.contentId);
  await command('toggleContextLock');
  await replaceLine(definition, 1, '// another line\nint probe(void) { return 3; }');
  assert.ok(await definition.save());
  const pinned = await waitForGraph(s => s.relation.treeId !== changed.relation.treeId);
  assert.equal(pinned.context.contentId, changed.context.contentId);
  assert.equal(pinned.context.locked, true);
  await command('closeRelation');
  await command('toggleContextLock');
  const caughtUp = await waitForGraph(s => !s.context.locked && s.context.targetStartLine === 2);
  assert.match(caughtUp.context.lines[2].text, /return 3/);
  await command('focusRelation');
  console.log('Cross-file Context follows a moved definition, preserves locks and catches up without Relation OK');

  await select('records.h', 'Record');
  await command('relationInstances');
  assert.deepEqual(names((await state()).relation), []);
  fs.writeFileSync(file('instance.c'), 'Alias job;\nAnother second_job;\n');
  await waitForGraph(s => s.relation.mode === 'instances' && names(s.relation).join() === 'job,second_job');
  fs.unlinkSync(file('instance.c'));
  await waitForGraph(s => s.relation.mode === 'instances' && !s.relation.right.length);
  console.log('Adding and deleting instances through direct and chained typedefs OK');

  // Simulate a language server alongside a live C index. The C file is too
  // large for a shard, and changing a .cpp-only exclusion reuses all shards.
  const selector = { scheme: 'file', pattern: new vscode.RelativePattern(root, 'provider/*') };
  const symbols = vscode.languages.registerDocumentSymbolProvider(selector, {
    provideDocumentSymbols(document) {
      const name = /^int (\w+)\(/.exec(document.lineAt(0).text)?.[1];
      if (!name) { return []; }
      const end = document.lineCount > 3 ? 2 : 0;
      return [new vscode.DocumentSymbol(name, '', vscode.SymbolKind.Function,
        new vscode.Range(0, 0, end, document.lineAt(end).text.length), new vscode.Range(0, 4, 0, 4 + name.length))];
    },
  });
  const references = vscode.languages.registerReferenceProvider(selector, {
    provideReferences() {
      const ref = (name, line, col) => new vscode.Location(vscode.Uri.file(file(`provider/${name}`)),
        new vscode.Range(line, col, line, col + 'from_provider'.length));
      return [...Array.from({ length: 20 }, (_, line) => ref('decls.hpp', line, 4)),
        ref('used.cpp', 1, 9), ref('used.cpp', 1, 9), ref('oversized.c', 1, 9)];
    },
  });
  try {
    await config.update('followCursor', false, target);
    await command('clear');
    const provided = await select('provider/root.cpp', 'from_provider');
    assert.deepEqual(names(provided.relation).sort(), ['cpp_user', 'large_before']);
    assert.ok(!limited(provided.relation));
    await command('newRelationWindow');
    await command('splitRelationColumns');
    const active = await select('unrelated.c', 'unrelated');
    const oversized = await vscode.workspace.openTextDocument(file('provider/oversized.c'));
    await replaceLine(oversized, 0, 'int large_after(void) {');
    assert.ok(await oversized.save());
    const saved = await waitForGraph(s => names(s.otherRelations[0]).includes('large_after'));
    assert.equal(saved.relation.treeId, active.relation.treeId);
    assert.deepEqual(names(saved.otherRelations[0]).sort(), ['cpp_user', 'large_after']);
    await config.update('indexExclude', ['provider/used.cpp'], target);
    await waitForGraph(s => names(s.otherRelations[0]).join() === 'large_after');
    await config.update('indexExclude', [], target);
    await waitForGraph(s => names(s.otherRelations[0]).includes('cpp_user'));
    console.log('Inactive provider graph handles oversized C saves and provider-only exclusions OK');
  } finally {
    references.dispose();
    symbols.dispose();
  }
};
