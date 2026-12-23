import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import './bookmarks.test';
import './gitChanges.test';
import { ContextSnapshots } from '../src/contextSnapshots';
import { IndexClient } from '../src/indexClient';
import { buildShard, changes, ShardStore } from '../src/indexShard';
import { IndexCoverage } from '../src/indexCoverage';
import { compileExclusions, directoryRule } from '../src/indexExclude';
import {
  chooseBestDefinition,
  classifyReference,
  computeContextRange,
  dedupeLocations,
  fileNameFromUri,
  isHeaderFile,
  locationKey,
  looksLikeFunctionDeclaration,
  makeLineExcerpt,
  normalizeDisplayPath,
} from '../src/core';

import {
  classifyCUse,
  classifyVariableUse,
  parseSourceFile,
} from '../src/cParser';

import type { SourceLocation } from '../src/protocol';

test('local version increments the PR suffix and restarts it on an upstream change', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'si-version-'));
  try {
    for (const file of ['scripts/local-version.cjs', 'package.json', 'package-lock.json', 'README.md', 'docs/USER_GUIDE.md']) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.copyFileSync(file, path.join(root, file));
    }
    const read = () => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/local-version.cjs', ...args], { cwd: root });
    const [base, revision] = read().version.split('-PR.');
    const [major, minor, patch] = base.split('.').map(Number);
    run('bump');
    assert.equal(read().version, `${base}-PR.${Number(revision) + 1}`);
    run('check');
    run('bump', `${major}.${minor}.${patch + 1}`);
    run('check');
    const next = `${major}.${minor}.${patch + 1}-PR.1`;
    assert.equal(read().version, next);
    assert.ok(read().displayName.includes(next));
    for (const doc of ['README.md', 'docs/USER_GUIDE.md']) {
      assert.ok(fs.readFileSync(path.join(root, doc), 'utf8').includes(`-${next}.vsix`));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('built-in directory exclusions are recursive and match whole directory names', () => {
  const excluded = compileExclusions([]);
  for (const dir of ['.codegraph', '.cursor', '.git', '.vscode', 'AUTOPACK', 'CHECK', 'UNPACK_TPK_NLD']) {
    assert.ok(excluded(`${dir}/a.c`), dir);
    assert.ok(excluded(`module/${dir}/nested/a.h`), dir);
    assert.ok(!excluded(`module/${dir}_extra/a.c`), dir);
  }
  assert.ok(!excluded('src/CHECK.c'));
});

test('font assets, generated source and XML are excluded without matching unrelated substrings', () => {
  const excluded = compileExclusions([], false);
  for (const file of ['src/FONT/a/b.c', 'fonts/x.h', 'lv_font_helvetica_bold_72.c', 'font16.inc',
    'foo_font.h', 'ui.XML', 'a.ttc', 'a.TTF', 'a.otf', 'a.WOFF2', 'a.bdf', 'a.fnt']) {
    assert.ok(excluded(file), file);
  }
  for (const file of ['ui.xml.c', 'src/fontawesome_helpers.c', 'src/front.c', 'src/mod_gui_font_universal.c']) {
    assert.ok(!excluded(file), file);
  }
});

test('incremental replacement unlinks only obsolete declarations and occurrences', () => {
  const store = new ShardStore();
  const file = (uri: string, text: string) => ({ ...buildShard(uri, uri, text), version: 1, digest: '' });
  const first = file('a.c', 'static int shared;\nint original(void) { return shared; }');
  const second = file('b.c', 'static int shared;\nint untouched(void) { return shared; }');
  store.replace('a.c', first, changes());
  store.replace('b.c', second, changes());
  const untouched = store.occurrences.get('untouched');
  assert.equal(store.declarations('shared').length, 2);
  const delta = changes();
  store.replace('a.c', file('a.c', 'int replacement(void) { return 0; }'), delta);
  assert.deepEqual([...delta.files], ['a.c']);
  assert.ok(delta.names.has('original') && delta.names.has('replacement') && !delta.names.has('untouched'));
  assert.equal(store.declarations('shared')[0].model, second.model);
  assert.equal(store.occurrences.get('shared')?.size, 1);
  assert.equal(store.occurrences.get('untouched'), untouched);
  assert.ok(!store.occurrences.has('original'));
  store.replace('a.c', undefined, changes());
  assert.deepEqual(store.declarations('replacement'), []);
  assert.equal(store.files.size, 1);
});

test('editing and reinserting a shard does not reorder the first references', () => {
  const store = new ShardStore();
  const put = (uri: string, tail = '') => store.replace(uri, {
    ...buildShard(uri, uri, `void f(void) { target(); target(); }\n${tail}`), version: 1, digest: '',
  }, changes());
  const hits = () => store.occurrencesFor('target').map(([file, words]) => [file.uri, ...words.map(w => w.character)]);
  put('b.c');
  put('a.c');
  const first = hits();
  assert.deepEqual(first, [['a.c', 15, 25], ['b.c', 15, 25]]);
  put('a.c', '// edit');
  assert.deepEqual(hits(), first);
  assert.deepEqual(store.occurrencesFor('missing'), []);
});

test('Context reuses open versions, drops closed documents and preserves a locked snapshot', () => {
  const cache = new ContextSnapshots();
  const doc = { version: 1, isClosed: false, lineCount: 1, lineAt() { return { text: `v${this.version}` }; } };
  const locked = cache.get(doc);
  assert.equal(cache.get(doc), locked);
  doc.version++;
  const updated = cache.get(doc);
  assert.notEqual(updated.id, locked.id);
  assert.equal(updated.lines[0].text, 'v2');
  doc.isClosed = true;
  cache.release(doc);
  doc.isClosed = false;
  const reopened = cache.get(doc);
  assert.notEqual(reopened.id, updated.id);
  cache.releaseClosed();
  assert.equal(cache.get(doc), reopened);
  doc.isClosed = true;
  cache.releaseClosed();
  doc.isClosed = false;
  assert.notEqual(cache.get(doc).id, reopened.id);
  assert.equal(locked.lines[0].text, 'v1');
});

test('Context bounds both recent document count and total cached lines', () => {
  const cache = new ContextSnapshots(2, 5);
  const doc = (lineCount: number) => ({ version: 1, isClosed: false, lineCount, lineAt: () => ({ text: 'int a;' }) });
  const a = doc(1), b = doc(1), c = doc(1), large = doc(5), tooLarge = doc(6);
  const first = cache.get(a);
  const second = cache.get(b);
  assert.equal(cache.get(a), first); // b is now the oldest
  cache.get(c);
  assert.equal(cache.get(a), first);
  assert.notEqual(cache.get(b), second);
  const saved = cache.get(large);
  assert.equal(cache.get(large), saved);
  assert.notEqual(cache.get(tooLarge), cache.get(tooLarge));
  assert.equal(cache.get(large), saved);
  assert.notEqual(cache.get(a), first);
  assert.notEqual(cache.get(large), saved);
});

test('worker reuses disk cache across restarts; hash, corruption, dirty buffers and force are handled', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'si-cache-'));
  let client = new IndexClient();
  t.after(() => {
    client.dispose();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  const request = { uri: 'file:///a.c', path: 'a.c', source: Buffer.from('int first;'), cacheDir };
  const cold = await client.index(request);
  assert.equal(cold.source, 'parsed');
  assert.equal((await client.index({ ...request, previous: cold.digest })).source, 'memory');
  client.dispose();
  client = new IndexClient();
  const warm = await client.index(request);
  assert.equal(warm.source, 'disk');
  assert.equal(warm.shard?.declarations.get('first')?.[0], warm.shard?.model.decls[0]);
  const edited = await client.index({ ...request, source: 'int unsaved;' });
  assert.equal(edited.source, 'parsed');
  assert.equal((await client.index(request)).source, 'disk');
  const saved = { ...request, source: Buffer.from('int unsaved;') };
  const result = await client.index({ ...saved, wasDirty: true, previous: edited.digest });
  assert.equal(result.source, 'memory');
  assert.equal(result.shard, undefined);
  assert.equal((await client.index(saved)).source, 'disk');
  assert.equal((await client.index({ ...request, force: true })).source, 'parsed');
  const changed = await client.index({ ...request, source: Buffer.from('int other;') });
  assert.equal(changed.source, 'parsed');
  assert.ok(changed.shard?.occurrences.has('other'));
  const files = fs.readdirSync(cacheDir);
  assert.equal(files.length, 1);
  fs.writeFileSync(path.join(cacheDir, files[0]), changed.digest + 'broken');
  assert.equal((await client.index({ ...request, source: Buffer.from('int other;') })).source, 'parsed');
});

test('index rules exclude nested directories, but not similarly named files or folders', () => {
  const excluded = compileExclusions(['**/test/**', 'sdk/vendor/**', '**/*_generated.c', 'lib/old', ' ']);
  for (const file of ['test/a.c', 'module/test/sub/b.h', 'sdk/vendor/v1/a.c', 'pkg/build/f.c',
    'lib/old/sub/f.h', 'nested/.hidden/data_generated.c', 'x_generated.c', 'out/test.h']) {
    assert.ok(excluded(file), file);
  }
  for (const file of ['tests/a.c', 'my_test/a.c', 'src/test_main.c', 'a/sdk/vendor/v.c', 'lib/older/f.h']) {
    assert.ok(!excluded(file), file);
  }
});

test('folder picker creates a literal workspace-relative pattern on Windows', () => {
  const rule = directoryRule('sdk\\vendor [1]\\src');
  const excluded = compileExclusions([rule], true);
  assert.ok(excluded('SDK/vendor [1]/src/sub/file.c'));
  assert.ok(!excluded('sdk/vendor 1/src/file.c'));
  assert.ok(!excluded('other/sdk/vendor [1]/src/sub/file.c'));
  assert.ok(!compileExclusions(['test/**'], false)('Test/a.c'));
});

test('index coverage tracks stale, skipped, failed and removed files without double counting', () => {
  const index = new IndexCoverage();
  assert.equal(index.snapshot().phase, 'empty');
  index.reset(['a', 'a', 'b']);
  index.set('a', 'current');
  index.set('b', 'skipped');
  assert.equal(index.snapshot().percent, 50);
  assert.equal(index.snapshot().phase, 'partial');
  index.set('b', 'failed');
  assert.equal(index.snapshot().skipped, 0);
  assert.equal(index.snapshot().failed, 1);
  index.set('a', 'pending');
  assert.equal(index.snapshot().percent, 0);
  index.set('a', 'current');
  index.set('b', undefined);
  assert.equal(index.snapshot().phase, 'ready');
  assert.equal(index.snapshot().percent, 100);
  assert.equal(index.snapshot('error').percent, 0);
  index.reset();
  assert.equal(index.snapshot('disabled').percent, 0);
});

test('large index does not show 100% with a stale file or unfinished merge', () => {
  const index = new IndexCoverage();
  for (let i = 0; i < 40001; i++) { index.set(String(i), 'current'); }
  assert.ok(index.snapshot('building').percent < 100);
  index.set('1', 'pending');
  assert.equal(index.snapshot().total, 40001);
  assert.equal(index.snapshot().percent, 99.9);
});

function location(
  uri: string,
  line: number,
  character = 4,
  endCharacter = 12,
): SourceLocation {
  return {
    uri,
    startLine: line,
    startCharacter: character,
    endLine: line,
    endCharacter,
  };
}

test('chooseBestDefinition prefers a C source definition over a header declaration', () => {
  const header = location('file:///repo/include/foo.h', 12);
  const source = location('file:///repo/src/foo.c', 40);
  const chosen = chooseBestDefinition(
    [
      { location: header, origin: 'definition' },
      { location: source, origin: 'declaration' },
    ],
    { languageId: 'c', currentUri: 'file:///repo/include/foo.h' },
  );
  assert.equal(chosen?.location.uri, source.uri);
});

test('chooseBestDefinition does not rewrite same-file inline definitions', () => {
  const inline = location('file:///repo/include/foo.h', 2);
  const chosen = chooseBestDefinition(
    [{ location: inline, origin: 'definition' }],
    { languageId: 'cpp', currentUri: 'file:///repo/include/foo.h' },
  );
  assert.equal(chosen?.location.uri, inline.uri);
});

test('dedupeLocations removes identical locations only', () => {
  const a = location('file:///a.c', 1);
  const b = location('file:///a.c', 1);
  const c = location('file:///a.c', 2);
  assert.equal(dedupeLocations([{ location: a }, { location: b }, { location: c }]).length, 2);
});

test('prototype lines are classified as declarations', () => {
  const samples = [
    'void APP_Model_Set29COutputs(void);',
    'static UINT8 calculate(UINT8 a, UINT8 b);',
    'MY_EXPORT int do_work(void) __attribute__((warn_unused_result));',
    'void callback(void (*handler)(int));',
    'virtual void on_event() const;',
    'std::vector<int> collect_values(void);',
  ];
  for (const line of samples) {
    assert.equal(looksLikeFunctionDeclaration(line, extractName(line)), true, line);
    assert.equal(
      classifyReference({
        name: extractName(line),
        lineText: line,
        isHeader: true,
        isFunction: true,
      }),
      'declaration',
      line,
    );
  }
});

test('inline callers and local prototypes on the same line stay distinct', () => {
  const line = 'void f(void) { extern void g(void); g(); }';
  const prototype = line.indexOf('g(');
  const call = line.lastIndexOf('g(');
  assert.equal(classifyCUse(line, prototype, prototype + 1, 'function'), 'declaration');
  assert.equal(classifyCUse(line, call, call + 1, 'function'), 'call');
});

test('call expressions are not mistaken for declarations', () => {
  const samples = [
    'APP_Model_Set29COutputs();',
    'ret = APP_Model_Set29COutputs();',
    'return APP_Model_Set29COutputs();',
    'if (APP_Model_Set29COutputs()) {',
    'p->APP_Model_Set29COutputs();',
    'obj.APP_Model_Set29COutputs();',
    'other(APP_Model_Set29COutputs());',
    'value = (int)APP_Model_Set29COutputs();',
  ];
  for (const line of samples) {
    assert.equal(looksLikeFunctionDeclaration(line, 'APP_Model_Set29COutputs'), false, line);
    assert.equal(
      classifyReference({
        name: 'APP_Model_Set29COutputs',
        lineText: line,
        isHeader: false,
        isFunction: true,
      }),
      'call',
      line,
    );
  }
});

test('member calls and comparisons are not classified as prototypes', () => {
  assert.equal(
    looksLikeFunctionDeclaration('p->APP_Model_Set29COutputs();', 'APP_Model_Set29COutputs'),
    false,
  );
  assert.equal(
    looksLikeFunctionDeclaration('if (a > APP_Model_Set29COutputs());', 'APP_Model_Set29COutputs'),
    false,
  );
});

test('function definitions are not classified as prototypes', () => {
  assert.equal(
    looksLikeFunctionDeclaration('void APP_Model_Set29COutputs(void) {', 'APP_Model_Set29COutputs'),
    false,
  );
  assert.equal(
    looksLikeFunctionDeclaration(
      'INT32 APP_Model_Set29COutputs(UINT8 value) // body next line',
      'APP_Model_Set29COutputs',
    ),
    false,
  );
});

test('extern variable declarations are separated from reads', () => {
  assert.equal(
    classifyReference({
      name: 'g_app_model_state',
      lineText: 'extern UINT8 g_app_model_state;',
      isHeader: true,
      isFunction: false,
    }),
    'declaration',
  );
  assert.equal(
    classifyReference({
      name: 'g_app_model_state',
      lineText: 'g_app_model_state = 1u;',
      isHeader: false,
      isFunction: false,
    }),
    'write',
  );
});

test('variable references distinguish reads and writes', () => {
  assert.equal(
    classifyReference({
      name: 'u8_temp',
      lineText: 'u8_temp = 0;',
      isHeader: false,
      isFunction: false,
    }),
    'write',
  );
  assert.equal(
    classifyReference({
      name: 'u8_temp',
      lineText: 'u8_temp += 1;',
      isHeader: false,
      isFunction: false,
    }),
    'write',
  );
  assert.equal(
    classifyReference({
      name: 'u8_temp',
      lineText: '++u8_temp;',
      isHeader: false,
      isFunction: false,
    }),
    'write',
  );
  assert.equal(
    classifyReference({
      name: 'u8_temp',
      lineText: 'if (u8_temp == 0) {',
      isHeader: false,
      isFunction: false,
    }),
    'read',
  );
  assert.equal(
    classifyReference({
      name: 'u8_temp',
      lineText: 'LOG("%d", u8_temp);',
      isHeader: false,
      isFunction: false,
    }),
    'read',
  );
});

test('context range keeps a long function beginning and reports truncation', () => {
  const range = computeContextRange({
    totalLines: 1000,
    targetStartLine: 200,
    targetEndLine: 200,
    symbolStartLine: 200,
    symbolEndLine: 700,
    contextLines: 12,
    maxLines: 80,
  });
  assert.equal(range.startLine, 198);
  assert.equal(range.endLine - range.startLine + 1, 80);
  assert.equal(range.truncatedBottom, true);
  assert.equal(range.truncatedTop, false);
});

test('context range centers a variable definition when space permits', () => {
  const range = computeContextRange({
    totalLines: 500,
    targetStartLine: 200,
    targetEndLine: 200,
    contextLines: 8,
    maxLines: 100,
  });
  assert.equal(range.startLine, 192);
  assert.equal(range.endLine, 208);
  assert.equal(range.truncatedBottom, false);
});

test('context range clamps to document edges', () => {
  const start = computeContextRange({
    totalLines: 20,
    targetStartLine: 1,
    targetEndLine: 1,
    contextLines: 10,
    maxLines: 100,
  });
  assert.equal(start.startLine, 0);
  assert.equal(start.endLine, 11);

  const end = computeContextRange({
    totalLines: 20,
    targetStartLine: 18,
    targetEndLine: 18,
    contextLines: 10,
    maxLines: 100,
  });
  assert.equal(end.endLine, 19);
  assert.equal(end.startLine, 8);
});

test('path helpers handle Windows file URIs', () => {
  assert.equal(
    fileNameFromUri('file:///d:/Desktop/demo/APP_Model.c'),
    'APP_Model.c',
  );
  assert.equal(isHeaderFile('file:///d:/repo/APP_Model.h'), true);
  assert.equal(isHeaderFile('file:///d:/repo/APP_Model.h.in'), false);
  assert.equal(normalizeDisplayPath('src\\module\\file.c'), 'src/module/file.c');
});

test('location identity normalizes equivalent file URI spellings', () => {
  if (process.platform !== 'win32') {
    return;
  }
  const lower = location('file:///d%3A/repo/APP_Model.c', 4, 5, 28);
  const upper = location('file:///D:/repo/APP_Model.c', 4, 5, 28);
  assert.equal(locationKey(lower), locationKey(upper));
});

test('line excerpt collapses whitespace and truncates', () => {
  assert.equal(makeLineExcerpt('  void   foo( void );  '), 'void foo( void );');
  assert.equal(makeLineExcerpt('abcdefghij', 5), 'abcd…');
});

test('every id requested by the webview is present in the rendered HTML', () => {
  const root = process.cwd();
  const script = fs.readFileSync(path.join(root, 'media', 'webview.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(root, 'src', 'webview.ts'), 'utf8');
  const scriptIds = new Set(
    [...script.matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]),
  );
  const htmlIds = new Set(
    [...htmlSource.matchAll(/id="([^"]+)"/g)].map((match) => match[1]),
  );
  const missing = [...scriptIds].filter((id) => !htmlIds.has(id));
  assert.deepEqual(missing, [], `Missing webview element ids: ${missing.join(', ')}`);
});

test('C parser indexes macros, typedefs, struct members, prototypes and definitions', () => {
  const root = process.cwd();
  const headerPath = path.join(root, 'test', 'cpp-demo', 'APP_Model.h');
  const sourcePath = path.join(root, 'test', 'cpp-demo', 'APP_Model.c');
  const header = parseSourceFile(
    'file:///demo/APP_Model.h',
    headerPath,
    fs.readFileSync(headerPath, 'utf8'),
  );
  const source = parseSourceFile(
    'file:///demo/APP_Model.c',
    sourcePath,
    fs.readFileSync(sourcePath, 'utf8'),
  );

  const macroNames = header.decls.filter((decl) => decl.kind === 'macro').map((decl) => decl.name);
  assert.ok(macroNames.includes('FALSE'));
  assert.ok(macroNames.includes('TRUE'));

  const typedefNames = header.decls.filter((decl) => decl.kind === 'typedef').map((decl) => decl.name);
  assert.ok(typedefNames.includes('UINT8'));
  assert.ok(typedefNames.includes('BOOL'));

  const state = header.decls.find((decl) => decl.name === 'APP_ModelState_t' && decl.kind === 'struct');
  assert.ok(state);
  assert.deepEqual(state.members?.map((member) => member.name), ['state', 'enabled']);
  assert.equal(state.isAnonymous, true);

  const prototypes = header.decls.filter((decl) => decl.kind === 'prototype').map((decl) => decl.name);
  assert.ok(prototypes.includes('APP_Model_Set29COutputs'));
  assert.ok(!prototypes.includes('APP_Model_ReadOutput'));

  const definition = source.decls.find((decl) => (
    decl.name === 'APP_Model_Set29COutputs' && decl.kind === 'function'
  ));
  assert.ok(definition);
  assert.equal(definition.isDefinition, true);

  const global = source.decls.find((decl) => decl.name === 'g_app_model');
  assert.ok(global);
  assert.equal(global.kind, 'variable');
  assert.equal(global.isDefinition, true);

  const externState = header.decls.find((decl) => decl.name === 'g_app_model_state');
  assert.ok(externState);
  assert.equal(externState.isDefinition, false);
  assert.match(externState.storage, /extern/);

  const callNames = source.calls.map((call) => call.name);
  assert.ok(callNames.includes('APP_Model_ReadOutput'));
  assert.ok(callNames.includes('APP_Model_WriteOutput'));
});

test('C parser separates struct values from pointers and records member operators', () => {
  const text = [
    'typedef struct {',
    '    UINT8 state;',
    '    UINT8 count;',
    '} ST;',
    'ST g_value;',
    'ST *gp_ptr;',
    'void reset(void)',
    '{',
    '    g_value.state = 1;',
    '    gp_ptr->state = 2;',
    '    g_value = g_value;',
    '    UINT8 *p = &g_value.state;',
    '}',
  ].join('\n');
  const model = parseSourceFile('file:///demo/state.c', 'D:/demo/state.c', text);
  const struct = model.decls.find((decl) => decl.name === 'ST' && decl.kind === 'struct');
  assert.ok(struct);
  assert.deepEqual(struct.members?.map((member) => member.name), ['state', 'count']);

  const value = model.decls.find((decl) => decl.name === 'g_value');
  const pointer = model.decls.find((decl) => decl.name === 'gp_ptr');
  assert.ok(value);
  assert.equal(value.isPointer, false);
  assert.ok(pointer);
  assert.equal(pointer.isPointer, true);
  assert.equal(pointer.baseType, 'ST');

  const valueAccess = model.memberAccesses.find((entry) => entry.owner === 'g_value');
  const pointerAccess = model.memberAccesses.find((entry) => entry.owner === 'gp_ptr');
  assert.ok(valueAccess);
  assert.equal(valueAccess.operator, '.');
  assert.ok(pointerAccess);
  assert.equal(pointerAccess.operator, '->');
  assert.equal(pointerAccess.member, 'state');

  const valueLine = model.lines[8];
  assert.equal(classifyVariableUse(valueLine, valueLine.indexOf('g_value'), valueLine.indexOf('g_value') + 7), 'read');
  const assignLine = model.lines[10];
  const firstValue = assignLine.indexOf('g_value');
  assert.equal(classifyVariableUse(assignLine, firstValue, firstValue + 7), 'write');
  assert.equal(classifyVariableUse(assignLine, assignLine.lastIndexOf('g_value'), assignLine.lastIndexOf('g_value') + 7), 'read');

  const definition = model.decls.find((decl) => decl.name === 'reset');
  assert.ok(definition);
  assert.equal(definition.kind, 'function');
  assert.equal(definition.isDefinition, true);
});

test('pointer typedef aliases keep the pointed-to struct and alias pointer flag', () => {
  const text = [
    'typedef struct {',
    '    UINT8 value;',
    '} *SP;',
    'SP g_sp;',
  ].join('\n');
  const model = parseSourceFile('file:///demo/sp.c', 'D:/demo/sp.c', text);
  const struct = model.decls.find((decl) => decl.kind === 'struct');
  assert.ok(struct);
  assert.ok(struct.name.startsWith('anon@'));
  assert.deepEqual(struct.members?.map((member) => member.name), ['value']);
  const alias = model.decls.find((decl) => decl.name === 'SP' && decl.kind === 'typedef');
  assert.ok(alias);
  assert.equal(alias.isPointer, true);
  const variable = model.decls.find((decl) => decl.name === 'g_sp');
  assert.ok(variable);
  assert.equal(variable.baseType, 'SP');
});

test('struct pointers and struct-returning functions keep the struct type', () => {
  const text = [
    'struct Data {',
    '    UINT8 value;',
    '};',
    'struct Data *g_data;',
    'struct Data get_data(void)',
    '{',
    '    struct Data local;',
    '    return local;',
    '}',
  ].join('\n');
  const model = parseSourceFile('file:///demo/data.c', 'D:/demo/data.c', text);
  const struct = model.decls.find((decl) => decl.name === 'Data' && decl.kind === 'struct');
  assert.ok(struct);
  assert.deepEqual(struct.members?.map((member) => member.name), ['value']);

  const pointer = model.decls.find((decl) => decl.name === 'g_data');
  assert.ok(pointer);
  assert.equal(pointer.isPointer, true);
  assert.equal(pointer.baseType, 'struct Data');

  const getter = model.decls.find((decl) => decl.name === 'get_data');
  assert.ok(getter);
  assert.equal(getter.kind, 'function');
  assert.equal(getter.typeText, 'struct Data');
});

test('ISR macro function definitions own their body references', () => {
  const text = [
    'IRQ_HANDLER(SPC5_PIT0_HANDLER)',
    '{',
    '    extern void TimerHandler(void);',
    '    PIT.CH[0].TFLG.R = 1;',
    '    TimerHandler();',
    '}',
    '',
    'void TimerHandler(void)',
    '{',
    '}',
  ].join('\n');
  const model = parseSourceFile('file:///demo/isr.c', 'D:/demo/isr.c', text);
  const isr = model.decls.find((decl) => decl.name === 'SPC5_PIT0_HANDLER');
  assert.ok(isr, 'Expected the ISR macro definition to create a function symbol');
  assert.equal(isr.kind, 'function');
  assert.equal(isr.displayName, 'IRQ_HANDLER');
  assert.equal(isr.isDefinition, true);
  assert.equal(isr.bodyStartLine, 1);
  assert.equal(isr.bodyEndLine, 5);

  const call = model.calls.find((entry) => entry.name === 'TimerHandler');
  assert.ok(call);
  assert.equal(call.line, 4);

  const owner = model.owners.find((entry) => entry.name === 'SPC5_PIT0_HANDLER');
  assert.ok(owner);
  assert.equal(owner.kind, 'function');
  assert.equal(owner.startLine, 0);
  assert.equal(owner.endLine, 5);

  const definition = model.decls.find((decl) => decl.name === 'TimerHandler' && decl.isDefinition);
  assert.ok(definition);
  assert.equal(definition.kind, 'function');
});

test('assembly parser records labels and call targets', () => {
  const text = [
    '    .global main',
    'main:',
    '    bl helper',
    '    bx lr',
    'helper:',
    '    bx lr',
  ].join('\n');
  const model = parseSourceFile('file:///demo/boot.s', 'D:/demo/boot.s', text);
  const labels = model.decls.filter((decl) => decl.kind === 'label').map((decl) => decl.name);
  assert.ok(labels.includes('main'));
  assert.ok(labels.includes('helper'));
  const calls = model.asmRefs.filter((entry) => entry.kind === 'call').map((entry) => entry.name);
  assert.ok(calls.includes('helper'));
  assert.equal(model.isAssembly, true);
});

function extractName(line: string): string {
  const match = /([A-Za-z_]\w*)\s*\(/.exec(line);
  assert.ok(match, `Expected an identifier in ${line}`);
  return match[1];
}
