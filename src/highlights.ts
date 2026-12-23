import * as vscode from 'vscode';

// Include digits in the token scan so "123foo" never yields a partial "foo".
const WORD = /[$\p{ID_Continue}\u200c\u200d]+/gu;
const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*$/u;
const REFRESH_MS = 80;
const EXTRA_LINES = 16;

interface Highlight {
  slot: number;
  decoration: vscode.TextEditorDecorationType;
}

function selectedSymbol(editor: vscode.TextEditor): string | undefined {
  const { document, selection } = editor;
  if (!selection.isSingleLine) {
    return undefined;
  }
  const range = selection.isEmpty
    ? document.getWordRangeAtPosition(selection.active, new RegExp(WORD))
    : selection;
  const text = range && document.getText(range).trim();
  return text && IDENTIFIER.test(text) ? text : undefined;
}

function createHighlight(active: Map<string, Highlight>): Highlight {
  const used = new Set(Array.from(active.values(), item => item.slot));
  let slot = 0;
  while (used.has(slot)) {
    slot++;
  }
  // Golden-angle spacing keeps adjacent colors distinct without a fixed palette limit.
  const hue = (42 + slot * 137.508) % 360;
  const decoration = vscode.window.createTextEditorDecorationType({
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    borderRadius: '3px',
    light: {
      backgroundColor: `hsla(${hue}, 85%, 53%, 0.28)`,
      border: `1px solid hsla(${hue}, 70%, 36%, 0.55)`,
    },
    dark: {
      backgroundColor: `hsla(${hue}, 85%, 66%, 0.24)`,
      border: `1px solid hsla(${hue}, 85%, 72%, 0.55)`,
    },
  });
  return { slot, decoration };
}

function render(editor: vscode.TextEditor, active: Map<string, Highlight>): void {
  const ranges = new Map<string, vscode.Range[]>();
  for (const symbol of active.keys()) {
    ranges.set(symbol, []);
  }

  // Scan each visible line once, overlapping the viewport for smoother scrolling.
  const { document } = editor;
  let nextLine = 0;
  for (const visible of editor.visibleRanges) {
    const first = Math.max(nextLine, visible.start.line - EXTRA_LINES);
    const last = Math.min(document.lineCount - 1, visible.end.line + EXTRA_LINES);
    for (let line = first; line <= last; line++) {
      for (const match of document.lineAt(line).text.matchAll(WORD)) {
        const start = match.index;
        ranges.get(match[0])?.push(new vscode.Range(line, start, line, start + match[0].length));
      }
    }
    nextLine = last + 1;
  }
  for (const [symbol, { decoration }] of active) {
    editor.setDecorations(decoration, ranges.get(symbol)!);
  }
}

export function registerHighlights(context: vscode.ExtensionContext): void {
  const active = new Map<string, Highlight>();
  const pending = new Set<vscode.TextEditor>();
  let timer: NodeJS.Timeout | undefined;

  function schedule(editor: vscode.TextEditor): void {
    if (!active.size) {
      return;
    }
    pending.add(editor);
    if (!timer) {
      timer = setTimeout(() => {
        timer = undefined;
        for (const visible of vscode.window.visibleTextEditors) {
          if (pending.has(visible)) {
            render(visible, active);
          }
        }
        pending.clear();
      }, REFRESH_MS);
    }
  }

  function clear(): void {
    clearTimeout(timer);
    timer = undefined;
    pending.clear();
    for (const { decoration } of active.values()) {
      decoration.dispose();
    }
    active.clear();
  }

  function toggle(): void {
    const editor = vscode.window.activeTextEditor;
    const symbol = editor && selectedSymbol(editor);
    if (!symbol) {
      void vscode.window.showInformationMessage('请选择一个标识符，或将光标放在标识符上。');
      return;
    }
    const existing = active.get(symbol);
    if (existing) {
      existing.decoration.dispose();
      active.delete(symbol);
      if (!active.size) {
        clear();
      }
    } else {
      active.set(symbol, createHighlight(active));
      vscode.window.visibleTextEditors.forEach(schedule);
    }
    vscode.window.setStatusBarMessage(`${existing ? '已取消高亮' : '已高亮'}：${symbol}`, 1800);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('sourceInsight.toggleHighlight', toggle),
    vscode.commands.registerCommand('sourceInsight.clearHighlights', () => {
      clear();
      vscode.window.setStatusBarMessage('已清除所有符号高亮', 1800);
    }),
    vscode.window.onDidChangeVisibleTextEditors(editors => editors.forEach(schedule)),
    vscode.window.onDidChangeTextEditorVisibleRanges(event => schedule(event.textEditor)),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (active.size && event.contentChanges.length) {
        for (const editor of vscode.window.visibleTextEditors) {
          if (editor.document === event.document) {
            schedule(editor);
          }
        }
      }
    }),
    { dispose: clear },
  );
}
