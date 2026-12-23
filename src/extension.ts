import * as vscode from 'vscode';
import { SourceInsightController } from './controller';
import { registerBookmarks } from './bookmarks';
import { registerHighlights } from './highlights';
import { selectExcludedDirectory } from './indexSettings';

const VIEW_ID = 'sourceInsight.contextRelation';

export function activate(context: vscode.ExtensionContext): void {
  const controller = new SourceInsightController(context);
  registerBookmarks(context);
  registerHighlights(context);

  const register = (command: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(command, handler),
    );
  };

  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(VIEW_ID, controller, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  register('sourceInsight.open', async () => {
    await controller.openPanel(undefined, true);
  });
  register('sourceInsight.detach', () => controller.detach('both'));
  register('sourceInsight.detachContext', () => controller.detach('context'));
  register('sourceInsight.detachRelation', () => controller.detach('relation'));
  register('sourceInsight.dock', () => controller.dock());
  register('sourceInsight.singleRelation', () => controller.arrange('single'));
  register('sourceInsight.splitRelationColumns', () => controller.arrange('columns'));
  register('sourceInsight.splitRelationRows', () => controller.arrange('rows'));
  register('sourceInsight.maximizeRelation', () => controller.toggleMaximize());
  register('sourceInsight.selectRelationTab', async (tabId) => {
    const id = typeof tabId === 'string' ? tabId : await controller.pickRelationTab();
    if (id) { await controller.selectRelationTab(id); }
  });
  register('sourceInsight.refresh', async () => {
    await controller.refresh(true);
  });
  register('sourceInsight.toggleFollow', async () => {
    await controller.toggleFollow();
  });
  register('sourceInsight.goToDefinition', async () => {
    await controller.goToDefinition();
  });
  register('sourceInsight.clear', async () => {
    await controller.clear();
  });
  register('sourceInsight.focusContext', async () => {
    await controller.focusPane('context');
  });
  register('sourceInsight.focusRelation', async () => {
    await controller.focusPane('relation');
  });
  register('sourceInsight.closeContext', () => controller.setPaneVisible('context', false));
  register('sourceInsight.closeRelation', () => controller.setPaneVisible('relation', false));
  register('sourceInsight.excludeDirectory', uri => selectExcludedDirectory(uri instanceof vscode.Uri ? uri : undefined));
  register('sourceInsight.openSettings', async () => {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      '@ext:onepiece-tools.source-insight-context-relation',
    );
  });
  register('sourceInsight.toggleContextLock', async () => {
    await controller.toggleLock('context');
  });
  register('sourceInsight.toggleRelationLock', async () => {
    await controller.toggleLock('relation');
  });
  register('sourceInsight.relationCallers', async () => {
    await controller.setRelationMode('callers');
  });
  register('sourceInsight.relationCallees', async () => {
    await controller.setRelationMode('callees');
  });
  register('sourceInsight.relationReferences', async () => {
    await controller.setRelationMode('references');
  });
  register('sourceInsight.relationBoth', async () => {
    await controller.setRelationMode('both');
  });
  register('sourceInsight.relationContains', async () => {
    await controller.setRelationMode('contains');
  });
  register('sourceInsight.relationType', async () => {
    await controller.setRelationMode('type');
  });
  register('sourceInsight.relationInstances', async () => {
    await controller.setRelationMode('instances');
  });
  register('sourceInsight.relationMemberAccess', async () => {
    await controller.setRelationMode('memberAccess');
  });
  register('sourceInsight.relationDeclarations', async () => {
    await controller.setRelationMode('declarations');
  });
  register('sourceInsight.rebuildIndex', async () => {
    await controller.rebuildIndex();
  });
  register('sourceInsight.increaseDepth', async () => {
    await controller.adjustDepth(1);
  });
  register('sourceInsight.decreaseDepth', async () => {
    await controller.adjustDepth(-1);
  });
  register('sourceInsight.newRelationWindow', async () => {
    await controller.newRelationTab();
  });
  register('sourceInsight.closeRelationWindow', async () => {
    await controller.closeActiveRelationTab();
  });
  register('sourceInsight.nextRelationView', async () => {
    await controller.cycleLayout();
  });
  register('sourceInsight.copyRelationTree', async () => {
    await controller.copyRelationTree();
  });
  register('sourceInsight.openUserGuide', async () => {
    const guide = vscode.Uri.joinPath(context.extensionUri, 'docs', 'USER_GUIDE.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', guide);
    } catch {
      await vscode.commands.executeCommand('vscode.open', guide);
    }
  });

  void controller.startBackgroundIndex();

  if (process.env.SOURCE_INSIGHT_TEST === '1') {
    register('sourceInsight.__getState', () => controller.getStateForTests());
    register('sourceInsight.__tileAction', (type, fromTab) => {
      if ((type === 'refresh' || type === 'toggleLock') && typeof fromTab === 'string') {
        return controller.onWebviewMessage({ type, pane: 'relation', fromTab });
      }
    });
    register(
      'sourceInsight.__previewNode',
      (nodeId: unknown, siteIndex: unknown) => controller.previewNodeForTests(
        String(nodeId),
        typeof siteIndex === 'number' ? siteIndex : undefined,
      ),
    );
  }
}

export function deactivate(): void {
  // All resources are disposed through the extension context subscriptions.
}
