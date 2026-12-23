import * as vscode from 'vscode';

export const SOURCE_GLOB = '**/*.{[cC],[hH],[sS],[aA][sS][mM],[iI][nN][cC]}';
const excluded = ['node_modules', 'build', 'out', 'dist', '.git', 'Debug', 'Release'];
export const EXCLUDE_GLOB = `{${excluded.map(dir => `**/${dir}/**`).join(',')}}`;

export function inIndexScope(uri: vscode.Uri): boolean {
  if (uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(uri)) { return false; }
  const parts = vscode.workspace.asRelativePath(uri, false).split(/[\\/]/);
  return !parts.slice(0, -1).some(part => excluded.includes(part));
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
