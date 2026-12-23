import * as vscode from 'vscode';
import { type GitRepository, watchRepositoryHead } from './gitChanges';
import { compileExclusions } from './indexExclude';

export const SOURCE_GLOB = '**/*.{[cC],[hH],[sS],[aA][sS][mM],[iI][nN][cC]}';

export class IndexScope {
  private readonly matchers = new Map<string, ReturnType<typeof compileExclusions>>();

  reset(): void { this.matchers.clear(); }

  excluded(uri: vscode.Uri): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) { return false; }
    const key = folder.uri.toString();
    let match = this.matchers.get(key);
    if (!match) {
      const rules = vscode.workspace.getConfiguration('sourceInsight', folder.uri).get<string[]>('indexExclude');
      match = compileExclusions(Array.isArray(rules) ? rules : []);
      this.matchers.set(key, match);
    }
    return match(vscode.workspace.asRelativePath(uri, false));
  }
}

interface GitExtension {
  getAPI(version: 1): {
    repositories: readonly GitRepository[];
    onDidOpenRepository: vscode.Event<GitRepository>;
    onDidCloseRepository: vscode.Event<GitRepository>;
  };
}

/** Git's own API also handles linked worktrees, where .git is not a directory. */
export function watchGitHead(
  rescan: () => void,
  log: (text: string) => void,
  onChanges: (files: readonly vscode.Uri[]) => void,
): vscode.Disposable {
  const listeners = new Map<GitRepository, vscode.Disposable>();
  const subscriptions: vscode.Disposable[] = [];
  let disposed = false;
  function observe(repo: GitRepository): void {
    if (disposed || listeners.has(repo)) { return; }
    listeners.set(repo, watchRepositoryHead(repo, rescan, log, onChanges));
  }
  void (async () => {
    const git = vscode.extensions.getExtension<GitExtension>('vscode.git');
    if (!git) { throw new Error('vscode.git not found'); }
    const extension = await git.activate();
    if (disposed) { return; }
    const api = extension.getAPI(1);
    api.repositories.forEach(observe);
    subscriptions.push(api.onDidOpenRepository(observe));
    subscriptions.push(api.onDidCloseRepository(repo => {
      listeners.get(repo)?.dispose();
      listeners.delete(repo);
    }));
  })().catch(error => {
    if (disposed) { return; }
    log(`Git HEAD listener unavailable: ${String(error)}`);
    rescan();
  });
  return new vscode.Disposable(() => {
    disposed = true;
    subscriptions.forEach(listener => listener.dispose());
    listeners.forEach(listener => listener.dispose());
    listeners.clear();
  });
}
