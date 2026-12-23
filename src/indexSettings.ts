import * as vscode from 'vscode';
import { relative } from 'node:path';
import { directoryRule } from './indexExclude';

export async function selectExcludedDirectory(uri?: vscode.Uri): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) {
    void vscode.window.showWarningMessage('请先打开工程文件夹，再选择排除目录。');
    return;
  }
  if (!uri) {
    const active = vscode.window.activeTextEditor?.document.uri;
    const folder = (active && vscode.workspace.getWorkspaceFolder(active)) || folders[0];
    const selected = await vscode.window.showOpenDialog({
      title: '选择要从 Source Insight 索引中排除的目录',
      defaultUri: folder.uri,
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      openLabel: '排除该目录及子目录',
    });
    uri = selected?.[0];
  }
  if (!uri) { return; }
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder || !relative(folder.uri.fsPath, uri.fsPath)) {
    void vscode.window.showWarningMessage('请选择工作区根目录下的子目录，不能排除整个工作区或外部目录。');
    return;
  }
  if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory)) {
    void vscode.window.showWarningMessage('请选择目录。文件规则请在 Source Insight 设置页底部的 Index Exclude 中添加。');
    return;
  }
  const pattern = directoryRule(vscode.workspace.asRelativePath(uri, false));
  const config = vscode.workspace.getConfiguration('sourceInsight', folder.uri);
  const rules = config.get<string[]>('indexExclude', []);
  if (rules.includes(pattern)) {
    vscode.window.setStatusBarMessage(`Source Insight: 已存在排除规则 ${pattern}`, 4000);
    return;
  }
  const target = vscode.workspace.workspaceFile ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
  await config.update('indexExclude', [...rules, pattern], target);
  vscode.window.setStatusBarMessage(`Source Insight: 已排除 ${pattern}`, 5000);
}
