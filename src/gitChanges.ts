import type { Disposable, Event, Uri } from 'vscode';

interface GitChange {
  readonly uri: Uri;
  readonly originalUri?: Uri;
  readonly renameUri?: Uri;
}

export interface GitRepository {
  readonly state: {
    readonly HEAD?: { name?: string; commit?: string };
    readonly onDidChange: Event<void>;
  };
  diffWith?(ref: string): Promise<readonly GitChange[]>;
}

export function watchRepositoryHead(
  repo: GitRepository,
  rescan: () => void,
  log: (text: string) => void,
  onChanges: (files: readonly Uri[]) => void,
): Disposable {
  let disposed = false;
  let commit = repo.state.HEAD?.commit;
  let name = repo.state.HEAD?.name;
  let pending = Promise.resolve();

  const listener = repo.state.onDidChange(() => {
    const { commit: next, name: nextName } = repo.state.HEAD ?? {};
    const previous = commit;
    const sameName = name === nextName;
    commit = next;
    name = nextName;
    if (previous === next && (next || sameName)) { return; }

    // Serialize adjacent HEAD pairs per repository, even if another checkout
    // finishes before the first diff. Only paths, never old contents, are sent.
    pending = pending.then(async () => {
      if (disposed) { return; }
      if (!previous || !next || !repo.diffWith) {
        rescan();
        return;
      }

      // vscode.git diffBetween uses A...B (merge base), which misses changes
      // removed by switching branches or going backwards. Compare trees A..B.
      const changes = await repo.diffWith(`${previous}..${next}`);
      if (disposed) { return; }
      const files = new Map<string, Uri>();
      for (const { uri, originalUri, renameUri } of changes) {
        for (const path of [originalUri, uri, renameUri]) {
          if (path) { files.set(path.toString(), path); }
        }
      }
      if (files.size) { onChanges([...files.values()]); }
    }).catch(error => {
      if (disposed) { return; }
      log(`Git HEAD diff failed: ${String(error)}`);
      rescan();
    });
  });
  return {
    dispose() {
      disposed = true;
      listener.dispose();
    },
  };
}
