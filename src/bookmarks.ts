import * as vscode from 'vscode';
import { BookmarkStore, bookmarkSuffix, type Bookmark } from './bookmarkModel';
import { fileNameFromUri } from './core';

const STATE_KEY = 'sourceInsight.bookmarks.v1';
const PICKER_VISIBLE = 'sourceInsight.bookmarksVisible';

interface BookmarkItem extends vscode.QuickPickItem {
  mark: Bookmark;
  saveHere?: boolean;
}

function label(mark: Bookmark): string {
  return mark.name ?? `${fileNameFromUri(mark.uri)}:${mark.line + 1}`;
}

export function registerBookmarks(context: vscode.ExtensionContext): void {
  const store = new BookmarkStore();
  for (const mark of context.workspaceState.get<Bookmark[]>(STATE_KEY, [])) {
    if (mark && typeof mark.uri === 'string' && Number.isSafeInteger(mark.line) && mark.line >= 0) {
      store.put({ ...mark });
    }
  }

  const gutter = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.joinPath(context.extensionUri, 'media', 'bookmark.svg'),
    gutterIconSize: 'contain',
    isWholeLine: true,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  const editButton = { iconPath: new vscode.ThemeIcon('edit'), tooltip: '重命名书签' };
  const deleteButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: '删除书签' };
  let picker: vscode.QuickPick<BookmarkItem> | undefined;
  let draft: Bookmark | undefined;
  let saveTimer: NodeJS.Timeout | undefined;

  function save(): void {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const snapshot = store.all().map(mark => ({ ...mark }));
    void context.workspaceState.update(STATE_KEY, snapshot).then(undefined, error => {
      void vscode.window.showErrorMessage(`无法保存书签：${error}`);
    });
  }

  function decorate(uri?: string): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const key = editor.document.uri.toString();
      if (uri && key !== uri) {
        continue;
      }
      const ranges: vscode.Range[] = [];
      for (const line of store.byFile.get(key)?.keys() ?? []) {
        if (line < editor.document.lineCount) {
          ranges.push(new vscode.Range(line, 0, line, 0));
        }
      }
      editor.setDecorations(gutter, ranges);
    }
  }

  function refreshList(active = picker?.activeItems[0]?.mark): void {
    if (!picker) {
      return;
    }
    if (!draft && !store.byFile.size) {
      picker.hide();
      return;
    }
    const items: BookmarkItem[] = [];
    for (const [uri, lines] of store.byFile) {
      const path = vscode.workspace.asRelativePath(vscode.Uri.parse(uri), true);
      for (const mark of lines.values()) {
        items.push({
          mark,
          label: `$(bookmark) ${label(mark)}`,
          description: `${path}:${mark.line + 1}`,
          alwaysShow: Boolean(draft),
          buttons: [editButton, deleteButton],
        });
      }
    }
    items.sort((a, b) => a.mark.uri.localeCompare(b.mark.uri) || a.mark.line - b.mark.line);
    if (draft) {
      const location = `${fileNameFromUri(draft.uri)}:${draft.line + 1}`;
      const existing = isStored(draft);
      items.unshift({
        mark: draft,
        saveHere: true,
        alwaysShow: true,
        label: existing ? '$(edit) 保存当前行书签' : '$(add) 添加当前行书签',
        description: location,
      });
      picker.title = `Source Insight · ${existing ? '编辑' : '添加'}书签 · ${location}`;
      picker.placeholder = `输入名称后按 Enter 保存，留空使用 ${location}`;
    } else {
      picker.title = `Source Insight · 全部书签 (${items.length})`;
      picker.placeholder = '搜索名称、文件路径或行号，按 Enter 跳转';
    }
    picker.items = items;
    const current = items.find(item => item.mark === active);
    if (current) {
      picker.activeItems = [current];
    }
  }

  function changed(uri?: string, typing = false): void {
    decorate(uri);
    refreshList();
    if (typing) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 250);
    } else {
      save();
    }
  }

  function currentLine(): Bookmark | undefined {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.isUntitled || editor.document.uri.scheme === 'output') {
      void vscode.window.showInformationMessage('请先打开已保存的文件。');
      return;
    }
    const uri = editor.document.uri.toString();
    const line = editor.selection.active.line;
    return store.byFile.get(uri)?.get(line) ?? { uri, line };
  }

  function isStored(mark: Bookmark): boolean {
    return store.byFile.get(mark.uri)?.get(mark.line) === mark;
  }

  function target(): Bookmark | undefined {
    if (picker) {
      const item = picker.activeItems[0];
      return item && !item.saveHere ? item.mark : undefined;
    }
    const mark = currentLine();
    if (mark && !isStored(mark)) {
      void vscode.window.showInformationMessage('当前行没有书签。');
      return;
    }
    return mark;
  }

  function remove(mark = target()): void {
    if (mark) {
      store.remove(mark);
      changed(mark.uri);
    }
  }

  function toggle(): void {
    const mark = currentLine();
    if (!mark) {
      return;
    }
    if (isStored(mark)) {
      remove(mark);
    } else {
      store.put(mark);
      changed(mark.uri);
    }
  }

  async function edit(mark = target()): Promise<void> {
    if (!mark) {
      return;
    }
    const existing = isStored(mark);
    const filter = draft ? '' : picker?.value;
    picker?.hide();
    const name = await vscode.window.showInputBox({
      title: existing ? '重命名书签' : '添加书签',
      prompt: '请输入书签名称',
      value: label(mark),
      validateInput: value => value.trim() ? undefined : '书签名称不能为空。',
    });
    if (name?.trim() && (!existing || isStored(mark))) {
      mark.name = name.trim();
      store.put(mark);
      changed(mark.uri);
    }
    if (filter !== undefined && !picker && store.byFile.size) {
      showList(filter, mark);
    }
  }

  async function jump(mark: Bookmark): Promise<void> {
    try {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(mark.uri));
      const line = Math.min(mark.line, document.lineCount - 1);
      await vscode.window.showTextDocument(document, {
        selection: new vscode.Range(line, 0, line, 0),
        preview: false,
      });
    } catch (error) {
      void vscode.window.showErrorMessage(`无法打开书签“${label(mark)}”：${error}`);
    }
  }

  function showList(filter = '', active?: Bookmark, addHere?: Bookmark): void {
    if (!addHere && !store.byFile.size) {
      void vscode.window.showInformationMessage('当前工作区还没有书签。');
      return;
    }
    if (picker) {
      picker.show();
      return;
    }
    const list = vscode.window.createQuickPick<BookmarkItem>();
    picker = list;
    draft = addHere;
    list.matchOnDescription = true;
    list.keepScrollPosition = true;
    list.value = draft?.name ?? filter;
    refreshList(draft ?? active);
    list.onDidChangeValue(() => {
      // While naming a bookmark, matching an existing label must not turn Enter into a jump.
      if (draft && list.items[0]?.saveHere) { list.activeItems = [list.items[0]]; }
    });
    list.onDidAccept(() => {
      const item = list.selectedItems[0] ?? list.activeItems[0];
      if (item?.saveHere && draft) {
        const mark = draft;
        mark.name = list.value.trim() || undefined;
        draft = undefined;
        store.put(mark);
        list.value = '';
        changed(mark.uri);
        vscode.window.setStatusBarMessage(`已保存书签：${label(mark)}`, 1800);
      } else if (item) {
        list.hide();
        void jump(item.mark);
      }
    });
    list.onDidTriggerItemButton(({ item, button }) => {
      if (button === editButton) {
        void edit(item.mark);
      } else if (button === deleteButton) {
        remove(item.mark);
      }
    });
    list.onDidHide(() => {
      picker = undefined;
      draft = undefined;
      void vscode.commands.executeCommand('setContext', PICKER_VISIBLE, false);
      list.dispose();
    });
    void vscode.commands.executeCommand('setContext', PICKER_VISIBLE, true);
    list.show();
  }

  context.subscriptions.push(
    gutter,
    vscode.commands.registerCommand('sourceInsight.toggleBookmark', toggle),
    vscode.commands.registerCommand('sourceInsight.addBookmark', () => {
      const mark = currentLine();
      if (mark) { showList('', undefined, mark); }
    }),
    vscode.commands.registerCommand('sourceInsight.renameBookmark', () => edit()),
    vscode.commands.registerCommand('sourceInsight.removeBookmark', () => remove()),
    vscode.commands.registerCommand('sourceInsight.showBookmarks', () => showList()),
    vscode.window.onDidChangeVisibleTextEditors(() => decorate()),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      const uri = document.uri.toString();
      const result = store.moveLines(uri, contentChanges, document.lineCount);
      if (result === 'moved') {
        changed(uri, true);
      } else if (result === 'redraw') {
        decorate(uri);
      }
    }),
    vscode.workspace.onDidRenameFiles(({ files }) => {
      const moved = store.remapFiles(key => {
        const uri = vscode.Uri.parse(key);
        for (const { oldUri, newUri } of files) {
          const suffix = bookmarkSuffix(uri, oldUri);
          if (suffix !== undefined) {
            return newUri.with({ path: newUri.path + suffix }).toString();
          }
        }
        return key;
      });
      if (moved) {
        changed();
      }
    }),
    vscode.workspace.onDidDeleteFiles(({ files }) => {
      const removed = store.remapFiles(key => {
        const uri = vscode.Uri.parse(key);
        return files.some(root => bookmarkSuffix(uri, root) !== undefined) ? undefined : key;
      });
      if (removed) {
        changed();
      }
    }),
    {
      dispose() {
        picker?.hide();
        if (saveTimer) {
          save();
        }
      },
    },
  );
  if (process.env.SOURCE_INSIGHT_TEST === '1') {
    context.subscriptions.push(vscode.commands.registerCommand('sourceInsight.__bookmarkPicker', (value?: string) => {
      if (!picker) { return undefined; }
      if (typeof value === 'string') { picker.value = value; }
      return { adding: Boolean(draft), value: picker.value, items: picker.items.map(item => item.label) };
    }));
  }
  decorate();
}
