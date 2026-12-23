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
};
