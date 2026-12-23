import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Uri } from 'vscode';
import { type GitRepository, watchRepositoryHead } from '../src/gitChanges';

function uri(path: string): Uri {
  return { toString: () => `file:///${path}` } as Uri;
}

function watch(diffWith?: GitRepository['diffWith']) {
  let head: GitRepository['state']['HEAD'] = { name: 'main', commit: 'A' };
  let notify: () => void = () => {};
  const updates: string[][] = [];
  const logs: string[] = [];
  let rescans = 0;
  const listener = watchRepositoryHead({
    state: {
      get HEAD() { return head; },
      onDidChange(fn) {
        notify = fn;
        return { dispose() { notify = () => {}; } };
      },
    },
    diffWith,
  }, () => rescans++, text => logs.push(text), files => updates.push(files.map(String)));
  return {
    updates, logs, listener,
    get rescans() { return rescans; },
    move(commit?: string, name?: string) {
      head = commit || name ? { commit, name } : undefined;
      notify();
    },
  };
}

test('Git compares HEAD trees directly, deduplicates both rename paths and leaves filtering to the index', async () => {
  const ranges: string[] = [];
  const git = watch(async range => {
    ranges.push(range);
    if (range === 'B..C') { return []; }
    return [
      { uri: uri('added.c') }, { uri: uri('removed.h') }, { uri: uri('README.md') },
      { originalUri: uri('old.s'), uri: uri('new.s'), renameUri: uri('new.s') },
      { originalUri: uri('before.c'), uri: uri('before.c'), renameUri: uri('after.c') },
    ];
  });
  git.move('A', 'other');
  git.move('B', 'other');
  git.move('B');
  git.move('C');
  await setImmediate();
  assert.deepEqual(ranges, ['A..B', 'B..C']);
  assert.deepEqual(git.updates, [[
    'file:///added.c', 'file:///removed.h', 'file:///README.md',
    'file:///old.s', 'file:///new.s', 'file:///before.c', 'file:///after.c',
  ]]);
  assert.equal(git.rescans, 0);
});

test('Git serializes rapid HEAD transitions and continues after a failed diff', async () => {
  const ranges: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const git = watch(async range => {
    ranges.push(range);
    if (range === 'A..B') { await gate; throw new Error('missing object'); }
    return [{ uri: uri('changed.c') }];
  });
  git.move('B');
  await setImmediate();
  git.move('C');
  await setImmediate();
  assert.deepEqual(ranges, ['A..B']);
  finish();
  await setImmediate();
  assert.deepEqual(ranges, ['A..B', 'B..C']);
  assert.equal(git.rescans, 1);
  assert.match(git.logs[0], /missing object/);
  assert.deepEqual(git.updates, [['file:///changed.c']]);
});

test('missing diff API falls back only when the commit changes', async () => {
  const git = watch();
  git.move('A', 'branch');
  git.move('B');
  await setImmediate();
  assert.equal(git.rescans, 1);
  assert.deepEqual(git.updates, []);
});

test('Git reconciles missing HEAD transitions and resumes diffs from the next valid commit', async () => {
  const ranges: string[] = [];
  const git = watch(async range => { ranges.push(range); return []; });
  git.move();
  git.move();
  git.move('C');
  git.move('D');
  await setImmediate();
  assert.equal(git.rescans, 2);
  assert.deepEqual(ranges, ['C..D']);
  assert.deepEqual(git.updates, []);
});

test('closing a repository suppresses in-flight and queued Git notifications', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const git = watch(async () => {
    await gate;
    return [{ uri: uri('stale.c') }];
  });
  git.move('B');
  await setImmediate();
  git.move();
  git.listener.dispose();
  finish();
  await setImmediate();
  assert.deepEqual(git.updates, []);
  assert.equal(git.rescans, 0);
});
