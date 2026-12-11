import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ToolId } from '../core/types';
import { RunService, type MatcherTool } from '../runner/runService';
import { openRunStore } from '../runner/sqliteRunStore';
import { BoardRepository } from '../storage/repository';
import { toLocale, translate } from '../shared/i18n';
import { BoardController } from './boardController';
import { CanvasController } from './canvasController';
import { ChatPanel } from './chatPanel';
import { JiraController } from './jiraController';

let controller: BoardController | undefined;

/** 통합 테스트에서 쓰는 API를 돌려준다. */
export function activate(context: vscode.ExtensionContext): { controller?: BoardController; runService?: RunService } {
  const locale = toLocale(vscode.env.language);
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let runService: RunService | undefined;
  let ready: Promise<void> = Promise.resolve();

  const requireController = (): BoardController | undefined => {
    if (!controller) void vscode.window.showWarningMessage(translate(locale, 'board.noWorkspace'));
    return controller;
  };

  let chat: ChatPanel | undefined;
  /** "새 채팅"으로 연 창들. 창마다 대화 파일과 에이전트 세션이 따로다. 닫으면 정리한다. */
  const extraChats = new Set<ChatPanel>();
  let chatCount = 1;
  context.subscriptions.push({
    dispose: () => {
      chat?.dispose();
      for (const c of extraChats) c.dispose();
    },
  });
  const chatDeps = (r: string) => ({
    context,
    root: r,
    locale,
    toolPaths: toolPathsSetting,
    models: () => vscode.workspace.getConfiguration('agentBoard').get<Partial<Record<ToolId, string>>>('chatModels') ?? {},
    cursorAcp: () => vscode.workspace.getConfiguration('agentBoard').get<boolean>('cursorAcp') ?? true,
    chatWorktrees: () => vscode.workspace.getConfiguration('agentBoard').get<boolean>('chatWorktrees') ?? false,
    newChat: () => void openNewChat(),
  });
  // 지금 창은 그대로 두고 빈 대화로 새 창을 연다.
  const openNewChat = async (): Promise<void> => {
    if (!root) return;
    const n = ++chatCount;
    // 시각만 쓰면 같은 밀리초에 연 두 창이 한 파일을 덮어쓴다. 무작위 ID를 붙인다.
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    const panel: ChatPanel = new ChatPanel({
      ...chatDeps(root),
      roomFile: path.join(root, '.agent-board', 'local', 'chat', `room-${id}.json`),
      title: `AI Chat ${n}`,
      onClosed: () => {
        extraChats.delete(panel);
        panel.dispose();
      },
    });
    extraChats.add(panel);
    await panel.open();
  };
  const chatPanel = (): ChatPanel | undefined => {
    if (!root) return void vscode.window.showWarningMessage(translate(locale, 'board.noWorkspace'));
    chat ??= new ChatPanel(chatDeps(root));
    return chat;
  };
  const toolPathsSetting = () => vscode.workspace.getConfiguration('agentBoard').get<Partial<Record<ToolId, string>>>('toolPaths') ?? {};

  if (root) {
    const repo = new BoardRepository(root, locale);
    controller = new BoardController(context, repo, locale);
    const toolPaths = () => vscode.workspace.getConfiguration('agentBoard').get<Partial<Record<ToolId, string>>>('toolPaths') ?? {};
    const config = () => vscode.workspace.getConfiguration('agentBoard');
    // 7단계: node:sqlite가 있으면 실행 기록을 .agent-board/local/board.db에 둔다(창 여러 개가 서로 덮어쓰지 않게). 없으면 기존 JSON.
    runService = new RunService(controller, openRunStore(repo.localDir), context.asAbsolutePath('dist/hook.js'), toolPaths, {
      autoCreate: () => config().get<boolean>('autoCreateCards', true),
      matcherTool: () => config().get<MatcherTool>('matcherTool', 'auto'),
      canvasGuide: context.asAbsolutePath('docs/canvas-guide.md'),
    });
    controller.runs = runService;
    controller.canvas = new CanvasController(controller, runService, context.asAbsolutePath('docs/canvas-guide.md'));
    const jira = new JiraController(controller, context.secrets);
    controller.jira = jira;
    context.subscriptions.push(controller, runService);
    // V-1: 활성화하면 실행 기록과 실제 프로세스를 대조한다.
    ready = jira
      .init()
      .then(() => controller!.reload())
      .then(() => runService!.init())
      .then(() => controller!.reload())
      .catch((err) => void vscode.window.showErrorMessage(`Agent Board: ${(err as Error).message}`));
    // 알림에 답할 때까지 기다리면 명령이 멈추므로 초기화와 분리한다.
    void ready.then(() => offerHooks(repo, runService!));
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('agentBoard.open', async () => {
      const c = requireController();
      if (!c) return;
      c.open();
      await ready;
      await c.reload();
    }),
    vscode.commands.registerCommand('agentBoard.openInBrowser', async () => {
      const c = requireController();
      if (!c) return;
      await ready;
      await c.openInBrowser();
    }),
    vscode.commands.registerCommand('agentBoard.createCard', async () => {
      const c = requireController();
      if (!c) return;
      const title = await vscode.window.showInputBox({ prompt: translate(locale, 'msg.newCardTitle') });
      if (!title) return;
      await ready;
      await c.createCard(title);
      c.open();
      await c.reload();
    }),
    vscode.commands.registerCommand('agentBoard.renumberCard', async () => {
      const c = requireController();
      if (!c) return;
      await c.reload();
      const pick = await vscode.window.showQuickPick(c.loadedCards.map((v) => ({ label: v.dir, description: v.card?.title })));
      if (pick) await c.handle({ type: 'renumberCard', dir: pick.label });
    }),
    vscode.commands.registerCommand('agentBoard.openSettings', async () => {
      const c = requireController();
      if (!c) return;
      c.open();
      await ready;
      await c.reload();
      c.post({ type: 'showSettings' });
    }),
    vscode.commands.registerCommand('agentBoard.installHooks', async () => {
      if (!requireController() || !runService) return;
      await ready;
      await runService.installHooksCommand();
    }),
    // 훅 끄기: 도구 설정에서 보드 훅만 뺀다.
    vscode.commands.registerCommand('agentBoard.uninstallHooks', async () => {
      if (!requireController() || !runService) return;
      await ready;
      await runService.uninstallHooksCommand();
    }),
    // Claude Code·Codex·Cursor 공용 채팅. @멘션이나 아래 선택으로 보낼 에이전트를 고른다.
    vscode.commands.registerCommand('agentBoard.openChat', async () => {
      await chatPanel()?.open();
    }),
    // 채팅 에이전트의 모델(Fable·Opus·GPT 등)을 팔레트에서 고른다.
    vscode.commands.registerCommand('agentBoard.chatModel', async () => {
      await chatPanel()?.pickModel();
    }),
    // 편집기 선택 영역(없으면 파일)을 채팅 입력창에 `path#L10-20` 참조로 넣는다.
    vscode.commands.registerCommand('agentBoard.addSelectionToChat', async () => {
      await chatPanel()?.addSelectionToChat();
    }),
    // GPT·Cursor 자문 → 코딩 오케스트레이션. 진행을 보고 Ctrl+C로 멈출 수 있게 터미널에서 CLI를 실행한다.
    vscode.commands.registerCommand('agentBoard.orchestrate', async () => {
      const c = requireController();
      if (!c || !root) return;
      const request = await vscode.window.showInputBox({ prompt: translate(locale, 'msg.orchestraRequest'), ignoreFocusOut: true });
      if (!request?.trim()) return;
      await ready;
      await c.reload();
      const none = { label: translate(locale, 'msg.orchestraNoCard'), description: '' };
      const cards = c.loadedCards.filter((v) => v.card).map((v) => ({ label: v.dir, description: v.card!.title }));
      const pick = cards.length ? await vscode.window.showQuickPick([none, ...cards], { placeHolder: translate(locale, 'msg.orchestraCard') }) : none;
      if (!pick) return;
      const args = [context.asAbsolutePath('dist/orchestra.js'), '--cwd', root, ...(pick === none ? [] : ['--card', pick.label]), request.trim()];
      const terminal = vscode.window.createTerminal({
        name: 'Agent Board Orchestra',
        cwd: root,
        // 확장 호스트의 Electron을 Node로 실행한다. PATH에 node가 없어도 된다.
        shellPath: process.execPath,
        shellArgs: args,
        env: { ELECTRON_RUN_AS_NODE: '1', AGENT_BOARD_TOOL_PATHS: JSON.stringify(toolPathsSetting()) },
      });
      terminal.show();
    }),
    vscode.commands.registerCommand('agentBoard.detectTools', async () => {
      if (!requireController() || !runService) return;
      await runService.detectTools();
      await controller!.reload();
    }),
    // 에이전트·다른 확장이 세션을 카드에 연결한다. 방금 만든 카드도 찾도록 먼저 다시 읽는다.
    vscode.commands.registerCommand('agentBoard.linkSession', async (cardId?: string, role?: string, tool?: string, sessionId?: string) => {
      if (!requireController() || !runService) return false;
      await ready;
      await controller!.reload();
      return runService.connectSession(cardId, role, tool, sessionId);
    }),
    // 터미널의 에이전트는 명령을 직접 부를 수 없어서 URI로 받는다.
    // 예: code --open-url "vscode://agent-board.agent-board/linkSession?card=TASK-1&role=implementer&tool=claude&session=<id>"
    vscode.window.registerUriHandler({
      handleUri: (uri) => {
        if (uri.path !== '/linkSession') return;
        const q = new URLSearchParams(uri.query);
        const get = (k: string) => q.get(k) ?? undefined;
        void vscode.commands.executeCommand('agentBoard.linkSession', get('card'), get('role'), get('tool'), get('session'));
      },
    }),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration('agentBoard.toolPaths') && runService) await runService.detectTools();
      // 설정 화면의 "이 기기" 값이 바뀌면 다시 그린다.
      if (e.affectsConfiguration('agentBoard')) await controller?.reload();
    }),
  );
  return { controller, runService };
}

/** 보드가 있는데 Hook이 없으면 설치를 권한다. 없으면 채팅 요청이 카드로 반영되지 않는다 (E-9). */
async function offerHooks(repo: BoardRepository, runService: RunService): Promise<void> {
  const config = vscode.workspace.getConfiguration('agentBoard');
  if (!config.get<boolean>('autoCreateCards', true) || runService.hooksInstalled() || !(await repo.isInitialized())) return;
  const locale = toLocale(vscode.env.language);
  const install = translate(locale, 'board.installHooks');
  const choice = await vscode.window.showInformationMessage(translate(locale, 'msg.hooksNeeded'), install, translate(locale, 'msg.later'));
  if (choice === install) {
    await runService.installHooksCommand();
    await controller?.reload();
  }
}

export function deactivate(): void {
  controller = undefined;
}
