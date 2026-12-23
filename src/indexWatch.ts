import * as vscode from 'vscode';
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

interface Repository {
  state: {
    readonly HEAD?: { name?: string; commit?: string };
    onDidChange: vscode.Event<void>;
  };
}

interface GitExtension {
  getAPI(version: 1): {
    repositories: readonly Repository[];
    onDidOpenRepository: vscode.Event<Repository>;
    onDidCloseRepository: vscode.Event<Repository>;
  };
}

/** Git's own API also handles linked worktrees, where .git is not a directory. */
export function watchGitHead(rescan: () => void, log: (text: string) => void): vscode.Disposable {
  const listeners = new Map<Repository, vscode.Disposable>();
  const subscriptions: vscode.Disposable[] = [];
  let disposed = false;
  function observe(repo: Repository): void {
    if (listeners.has(repo)) { return; }
    const head = () => `${repo.state.HEAD?.name ?? ''}:${repo.state.HEAD?.commit ?? ''}`;
    let previous = head();
    listeners.set(repo, repo.state.onDidChange(() => {
      const next = head();
      if (previous !== next) {
        previous = next;
        rescan();
      }
    }));
  }
  const git = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (git) {
    void (async () => {
      const extension = await git.activate();
      if (disposed) { return; }
      const api = extension.getAPI(1);
      api.repositories.forEach(observe);
      subscriptions.push(api.onDidOpenRepository(observe), api.onDidCloseRepository(repo => {
        listeners.get(repo)?.dispose();
        listeners.delete(repo);
      }));
    })().catch(error => log(`Git HEAD listener unavailable: ${String(error)}`));
  }
  return new vscode.Disposable(() => {
    disposed = true;
    subscriptions.forEach(listener => listener.dispose());
    listeners.forEach(listener => listener.dispose());
  });
}
