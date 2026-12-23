import assert from 'node:assert/strict';
import test from 'node:test';
import { BookmarkStore, bookmarkSuffix } from '../src/bookmarkModel';

const uri = 'file:///src/main.c';
const other = 'file:///test/main.c';

function bookmarks(...lines: number[]): BookmarkStore {
  const store = new BookmarkStore();
  for (const line of lines) {
    store.put({ uri, line });
  }
  return store;
}

function change(start: number, character: number, end: number, text: string) {
  return {
    range: { start: { line: start, character }, end: { line: end } },
    rangeOffset: start * 100 + character,
    rangeLength: (end - start) * 100,
    text,
  };
}

test('one bookmark per file and line, independent of labels and duplicate basenames', () => {
  const store = bookmarks(5);
  store.put({ uri, line: 5, name: '入口' });
  store.put({ uri: other, line: 5, name: '入口' });
  assert.equal(store.all().length, 2);
  store.remove(store.byFile.get(uri)!.get(5)!);
  assert.equal(store.byFile.has(uri), false);
  assert.deepEqual(store.all(), [{ uri: other, line: 5, name: '入口' }]);
});

test('a line follows insertion at column zero but not a split after its first character', () => {
  const store = bookmarks(2, 4);
  assert.equal(store.moveLines(uri, [change(2, 0, 2, 'a\r\nb\r\n')], 9), 'moved');
  assert.deepEqual([...store.byFile.get(uri)!.keys()], [4, 6]);
  store.moveLines(uri, [change(4, 3, 4, '\n')], 10);
  assert.deepEqual([...store.byFile.get(uri)!.keys()], [4, 7]);
  assert.equal(store.moveLines(uri, [change(2, 0, 2, 'text')], 10), 'skip');
  assert.equal(store.moveLines(other, [change(0, 0, 0, '\n')], 10), 'skip');
});

test('multi-cursor edits use the original line coordinates regardless of input order', () => {
  const edits = [change(1, 0, 1, '\n\n'), change(4, 0, 6, ''), change(8, 3, 8, '\n')];
  for (const changes of [edits, [...edits].reverse()]) {
    const store = bookmarks(0, 2, 6, 8, 10);
    store.moveLines(uri, changes, 12);
    assert.deepEqual([...store.byFile.get(uri)!.keys()], [0, 4, 6, 8, 11]);
  }
});

test('deleted lines coalesce with the surviving bookmark and stay within the document', () => {
  const store = bookmarks(3, 4, 5, 8);
  const survivor = store.byFile.get(uri)!.get(5)!;
  store.moveLines(uri, [change(3, 0, 5, '')], 7);
  assert.equal(store.byFile.get(uri)!.get(3), survivor);
  assert.deepEqual([...store.byFile.get(uri)!.keys()], [3, 6]);
  store.moveLines(uri, [change(0, 0, 6, '')], 1);
  assert.deepEqual([...store.byFile.get(uri)!.keys()], [0]);
});

test('bulk replacement preserves relative lines inside the replacement', () => {
  const store = bookmarks(1, 2, 6);
  store.moveLines(uri, [change(0, 0, 6, 'a\nb\nc\nd')], 4);
  assert.deepEqual([...store.byFile.get(uri)!.keys()], [1, 2, 3]);
  assert.equal(store.moveLines(uri, [change(0, 0, 3, 'e\nf\ng\nh')], 4), 'redraw');
});

test('folder operations match complete path segments and respect remote authorities', () => {
  const root = { scheme: 'vscode-remote', authority: 'host', path: '/repo/src' };
  const file = { ...root, path: '/repo/src/sub/main.c' };
  assert.equal(bookmarkSuffix(root, root), '');
  assert.equal(bookmarkSuffix(file, root), '/sub/main.c');
  assert.equal(bookmarkSuffix({ ...file, path: '/repo/src2/main.c' }, root), undefined);
  assert.equal(bookmarkSuffix({ ...file, authority: 'host2' }, root), undefined);
  assert.equal(bookmarkSuffix({ ...file, scheme: 'file' }, root), undefined);
});

test('batch renames resolve original paths once; deleting a file leaves other files intact', () => {
  const store = bookmarks(2);
  store.put({ uri: other, line: 8, name: 'test' });
  assert.equal(store.remapFiles(key => key === uri ? other : uri), true);
  assert.equal(store.byFile.get(uri)!.get(8)!.name, 'test');
  assert.equal(store.remapFiles(key => key === uri ? undefined : key), true);
  assert.deepEqual(store.all(), [{ uri: other, line: 2 }]);
  assert.equal(store.remapFiles(key => key), false);
});
