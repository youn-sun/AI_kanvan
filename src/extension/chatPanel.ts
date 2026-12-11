// Claude Code·Codex·Cursor 공용 채팅 패널. 채팅방(orchestra/chat)과 웹뷰를 잇는다.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { ADAPTERS } from '../adapters';
import { TOOL_IDS, type ToolId } from '../core/types';
import { AcpAgent, AcpHost } from '../orchestra/acp';
import { CliAgent } from '../orchestra/agents';
import { ChatRoom, ChatWorkspace } from '../orchestra/chat';
import { inboxTarget, inboxText, type InboxDirective } from '../orchestra/inbox';
import { CodexChatAgent } from '../orchestra/codexChat';
import { loadConfig } from '../orchestra/config';
import { listModels } from '../orchestra/models';
import { boardHookCommand } from '../runner/hookInstall';
import { AGENT_NAMES, APPROVAL_MODES, CHAT_IMAGE_DIR, CHAT_MODES, effortLevels, isEffort, DEFAULT_APPROVAL_MODE, IMAGE_MIMES, MAX_IMAGE_BYTES, editorReference, imageExtension, type ChatAgentId, type ChatAgentInfo, type ChatModelOption, type ChatToExtension, type ChatToWebview } from '../shared/chat';
import { translate, type Locale } from '../shared/i18n';
import { changesSince, restore, snapshot } from '../runner/checkpoint';
import { applyChanges, chatWorktreePath, collectChanges, prepareWorktree, repoTop, withRootLock } from '../runner/chatWorktree';
import { git, isTracked } from '../runner/git';
import { resumeInTerminal } from '../runner/openSession';
import { AgentMail } from '../runner/agentMail';
import { dropOutbox, forgetTaken, writeOutbox } from '../runner/outbox';
import { RunStore } from '../runner/runStore';
import { findBinary } from '../runner/tools';
import { readTextIfExists } from '../storage/fsutil';
import { renderWebviewHtml } from './webviewHtml';
import { ChatDiff } from './chatDiff';

const LIVE_DIFF_CHARS = 40_000;

/**
 * OS 클립보드의 이미지를 PNG로 읽는다(macOS). 웹뷰는 Cmd+Ctrl+Shift+4 스크린샷 같은 클립보드 이미지를
 * 파일로 넘겨주지 않을 때가 있어 확장이 직접 읽는다. 이미지가 없거나 macOS가 아니면 undefined.
 */
export async function readClipboardImage(): Promise<Buffer | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const tmp = path.join(os.tmpdir(), `agent-board-clip-${randomUUID()}.png`);
  const script = [
    `set f to open for access (POSIX file ${JSON.stringify(tmp)}) with write permission`,
    'try',
    '  write (the clipboard as «class PNGf») to f',
    'end try',
    'close access f',
  ].join('\n');
  try {
    await new Promise<void>((resolve, reject) => execFile('osascript', ['-e', script], { timeout: 5000 }, (err) => (err ? reject(err) : resolve())));
    const bytes = await fs.readFile(tmp);
    return bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** 실시간 리뷰용 diff. 추적 중인 파일은 HEAD와의 diff, 새 파일은 내용 전체를 +줄로 보인다. git 저장소가 아니면 내용만. */
export async function liveDiff(root: string, files: string[]): Promise<string> {
  const rels = [...new Set(files.map((f) => (path.isAbsolute(f) ? path.relative(root, f) : f)))].filter((f) => f && !f.startsWith('..'));
  const tracked: string[] = [];
  const fresh: string[] = [];
  for (const f of rels) ((await isTracked(root, f)) ? tracked : fresh).push(f);
  let out = tracked.length ? await git(root, ['diff', 'HEAD', '--', ...tracked]).catch(() => '') : '';
  for (const f of fresh) {
    if (out.length > LIVE_DIFF_CHARS) break;
    const text = await readTextIfExists(path.join(root, f));
    if (text === undefined) continue;
    out += `\n--- /dev/null\n+++ b/${f} (new file)\n${text.split('\n').map((l) => `+${l}`).join('\n')}\n`;
  }
  return out.length > LIVE_DIFF_CHARS ? `${out.slice(0, LIVE_DIFF_CHARS)}\n… (truncated)` : out;
}

export interface ChatPanelDeps {
  context: vscode.ExtensionContext;
  root: string;
  locale: Locale;
  toolPaths: () => Partial<Record<ToolId, string>>;
  /** 이 기기에서 쓸 에이전트별 모델 */
  models: () => Partial<Record<ToolId, string>>;
  /** Cursor를 상주 ACP 프로세스로 쓴다. 지원하지 않는 CLI면 자동으로 headless 방식으로 돌아간다. 없으면 true */
  cursorAcp?: () => boolean;
  /** 6단계: 쓰기 모드에서 에이전트마다 worktree에서 일한다. 없으면 false */
  chatWorktrees?: () => boolean;
  /** 이 창의 대화를 저장할 파일. 없으면 기본 대화(room.json). 새 채팅 창은 각자 파일을 쓴다 */
  roomFile?: string;
  /** 창 제목. 없으면 "AI Chat" */
  title?: string;
  /** "새 채팅"을 누르면: 지금 창은 그대로 두고 새 채팅 창을 연다 */
  newChat?: () => void;
  /** 사용자가 창을 닫으면 (새 채팅 창은 이때 정리한다) */
  onClosed?: () => void;
}

/** 작업 폴더별 공용 상태. 여러 채팅 창이 같은 작업 트리를 쓰므로 되돌리기·복원 잠금을 함께 본다. */
const workspaces = new Map<string, ChatWorkspace>();

/** 채팅 창이 여러 개여도 진단 로그는 한 곳에 모은다. */
let sharedLog: vscode.LogOutputChannel | undefined;
let sharedLogUsers = 0;

/** 쓰기 모드에서 각 CLI에 줄 기본 옵션. 카드 구현자 기본값과 같다. */
const WRITE_OPTIONS: Record<ToolId, Record<string, string>> = {
  claude: { permissionMode: 'acceptEdits' },
  codex: { sandbox: 'workspace-write' },
  cursor: {},
};

export class ChatPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private room?: ChatRoom;
  private loading?: Promise<ChatRoom>;
  private chatDiff?: ChatDiff;
  private get workspace(): ChatWorkspace {
    let ws = workspaces.get(this.d.root);
    if (!ws) workspaces.set(this.d.root, (ws = new ChatWorkspace()));
    return ws;
  }
  private agents: ChatAgentInfo[] = [];
  /** 에이전트별 모델 목록. Cursor는 CLI를 띄워야 해서 한 번만 읽는다. */
  private catalog = new Map<ChatAgentId, Promise<ChatModelOption[]>>();
  /** 채팅 웹뷰의 로드·오류 기록. 화면이 비어 보일 때 원인을 찾는다. */
  private readonly log = (sharedLog ??= vscode.window.createOutputChannel('Agent Board Chat', { log: true }));

  /** 채팅 웹뷰에 포커스가 가면 activeTextEditor가 비므로, 마지막으로 보던 편집기를 기억한다. */
  private lastEditor?: vscode.TextEditor;
  private readonly editorWatch: vscode.Disposable;
  private webviewReady = false;
  private pendingInsert = '';

  constructor(private readonly d: ChatPanelDeps) {
    sharedLogUsers += 1;
    this.lastEditor = vscode.window.activeTextEditor;
    this.editorWatch = vscode.window.onDidChangeActiveTextEditor((e) => {
      if (e && e.document.uri.scheme === 'file') this.lastEditor = e;
    });
  }

  private disposed = false;

  dispose(): void {
    // 창을 닫으면 onClosed → dispose가 다시 불릴 수 있어 한 번만 정리한다.
    if (this.disposed) return;
    this.disposed = true;
    this.room?.stop();
    if (this.room) this.workspace.rooms.delete(this.room);
    this.closeAcp();
    this.agentMail?.close();
    this.chatDiff?.dispose();
    this.panel?.dispose();
    this.editorWatch.dispose();
    if (--sharedLogUsers <= 0) {
      sharedLog?.dispose();
      sharedLog = undefined;
    }
  }

  /** 첨부 이미지를 작업 폴더의 채팅 이미지 폴더에 저장하고 입력창에 ![이름](경로)를 넣는다. 이름은 새로 지어 경로 조작을 막는다. */
  private async insertImage(name: string, ext: string, bytes: Buffer): Promise<void> {
    const detected = imageExtension(bytes);
    if (!detected || detected !== ext) {
      void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageUnsupported'));
      return;
    }
    const file = `${randomUUID()}.${ext}`;
    const rel = `${CHAT_IMAGE_DIR}/${file}`;
    await fs.mkdir(path.join(this.d.root, CHAT_IMAGE_DIR), { recursive: true });
    await fs.writeFile(path.join(this.d.root, rel), bytes, { flag: 'wx', mode: 0o600 });
    const alt = name.replace(/[[\]()@\r\n]/g, '').slice(0, 60) || 'image';
    this.pendingInsert += `![${alt}](${rel}) `;
    this.flushInsert();
  }

  /** 편집기 선택 영역(없으면 파일)을 채팅 입력창에 참조로 넣는다. 명령 `agentBoard.addSelectionToChat`과 📎 버튼이 쓴다. */
  async addSelectionToChat(editor = vscode.window.activeTextEditor ?? this.lastEditor, pickIfNoSelection = false): Promise<void> {
    // 편집기가 없거나(📎 버튼에서) 고른 영역이 없으면 Finder(파일 대화상자)로 파일·폴더를 고르게 한다.
    if (!editor || editor.document.uri.scheme !== 'file' || (pickIfNoSelection && editor.selection.isEmpty)) {
      await this.pickFilesToChat(editor?.document.uri);
      return;
    }
    const file = editor.document.uri.fsPath;
    const rel = path.relative(this.d.root, file);
    const shown = rel.startsWith('..') || path.isAbsolute(rel) ? file : rel;
    const sel = editor.selection;
    // 끝이 다음 줄 맨 앞이면(줄 단위 선택) 그 줄은 빼고, 선택이 없으면 파일만 넣는다.
    const endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    const text = sel.isEmpty ? editorReference(shown) : editorReference(shown, sel.start.line + 1, endLine);
    this.pendingInsert += `${text} `;
    await this.open();
    this.flushInsert();
  }

  /**
   * 답 하나가 고치기 전 상태로 작업 트리를 되돌린다. 그 뒤에 다른 에이전트나 사용자가 고친 것도 함께 돌아가므로
   * 바뀔 파일을 보여 주고 확인을 받는다. 진행 중인 답이 있으면 하지 않는다.
   */
  private async rewind(room: ChatRoom, id: string): Promise<void> {
    const ko = this.d.locale === 'ko';
    const m = room.state.messages.find((x) => x.id === id);
    if (!m?.checkpoint) return;
    // 다른 채팅 창의 답도 같은 작업 트리를 고치므로 작업 폴더 전체로 본다.
    const busy = () => this.workspace.busy();
    if (busy()) {
      void vscode.window.showWarningMessage(ko ? '진행 중인 답이 끝난 뒤에 되돌릴 수 있어요.' : 'Wait for running replies to finish before rewinding.');
      return;
    }
    const current = await snapshot(this.d.root);
    if (!current) return;
    const plan = await changesSince(this.d.root, m.checkpoint.tree, current);
    const files = [...plan.restore, ...plan.remove];
    if (!files.length) {
      void vscode.window.showInformationMessage(ko ? '되돌릴 변경이 없어요.' : 'Nothing to rewind.');
      return;
    }
    // 이 답부터 뒤의 에이전트 답들이 고쳤다고 기록한 파일. 그 밖의 변경은 사용자가 직접 고쳤거나 셸 명령이 만든 것이다.
    const start = room.state.messages.indexOf(m);
    const agentFiles = new Set(
      room.state.messages
        .slice(start)
        .filter((x) => x.from !== 'user')
        .flatMap((x) => x.changes ?? [])
        .map((f) => (path.isAbsolute(f) ? path.relative(this.d.root, f) : f).split(path.sep).join('/')),
    );
    const byAgents = files.filter((f) => agentFiles.has(f));
    const others = files.filter((f) => !agentFiles.has(f));
    const list = (fs: string[]) => fs.slice(0, 12).join('\n') + (fs.length > 12 ? `\n… +${fs.length - 12}` : '');
    const ok = ko ? '되돌리기' : 'Rewind';
    const onlyAgents = ko ? `AI가 고친 파일만 (${byAgents.length})` : `Only files the AI changed (${byAgents.length})`;
    const everything = ko ? `전부 되돌리기 (${files.length})` : `Rewind everything (${files.length})`;
    const who = AGENT_NAMES[m.from as ChatAgentId];
    const choice = others.length
      ? await vscode.window.showWarningMessage(
          ko
            ? `${who}의 이 답 이전 상태로 되돌려요. 바뀐 파일 ${files.length}개 중 ${others.length}개는 AI 기록에 없어요(직접 고쳤거나 명령이 만든 파일). 어디까지 되돌릴까요?`
            : `Rewind to before this reply by ${who}. ${others.length} of ${files.length} changed file(s) are not in the AI's records (edited by you or created by commands). What should be rewound?`,
          {
            modal: true,
            detail: `${ko ? 'AI가 고친 파일' : 'Changed by the AI'}:\n${list(byAgents) || '-'}\n\n${ko ? 'AI 기록에 없는 변경' : 'Not in the AI records'}:\n${list(others)}`,
          },
          ...(byAgents.length ? [onlyAgents] : []),
          everything,
        )
      : await vscode.window.showWarningMessage(
          ko ? `${who}의 이 답 이전 상태로 파일 ${files.length}개를 되돌려요.` : `Restore ${files.length} file(s) to before this reply by ${who}.`,
          { modal: true, detail: list(files) },
          ok,
        );
    if (choice !== ok && choice !== onlyAgents && choice !== everything) return;
    const only = choice === onlyAgents ? byAgents : undefined;
    if (busy()) {
      void vscode.window.showWarningMessage(ko ? '진행 중인 답이 끝난 뒤에 되돌릴 수 있어요.' : 'Wait for running replies to finish before rewinding.');
      return;
    }
    const tree = m.checkpoint.tree;
    // 되돌리기는 worktree 반영과 같은 저장소 잠금 안에서 한다(둘 다 작업 트리를 쓴다).
    const done = await this.workspace.lockRestore(() => withRootLock(this.d.root, () => restore(this.d.root, tree, current, only)));
    if (!done) {
      void vscode.window.showWarningMessage(ko ? '작업 트리가 바뀌었어요. 되돌릴 파일을 다시 확인해 주세요.' : 'The working tree changed. Review the files again before rewinding.');
      return;
    }
    m.checkpoint.rewoundAt = new Date().toISOString();
    await room.save();
    void vscode.window.showInformationMessage(
      ko ? `파일 ${done.restore.length + done.remove.length}개를 되돌렸어요.` : `Rewound ${done.restore.length + done.remove.length} file(s).`,
    );
  }

  /** Finder에서 고른 파일·폴더를 참조로 넣는다. 이미지는 첨부(미리보기·에이전트가 그림으로 봄)로 넣는다. */
  private async pickFilesToChat(near?: vscode.Uri): Promise<void> {
    const ko = this.d.locale === 'ko';
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: true,
      defaultUri: near ? vscode.Uri.file(path.dirname(near.fsPath)) : vscode.Uri.file(this.d.root),
      openLabel: ko ? '채팅에 추가' : 'Add to chat',
      title: ko ? '채팅에 넣을 파일·폴더' : 'Files or folders to add to chat',
    });
    if (!picked?.length) return;
    const imageExts = Object.values(IMAGE_MIMES);
    for (const uri of picked) {
      const ext = path.extname(uri.fsPath).slice(1).toLowerCase().replace('jpeg', 'jpg');
      if (imageExts.includes(ext)) {
        const bytes = await fs.readFile(uri.fsPath).catch(() => undefined);
        if (bytes && bytes.length <= MAX_IMAGE_BYTES) {
          await this.insertImage(path.basename(uri.fsPath), ext, bytes);
          continue;
        }
        // 너무 큰 이미지는 첨부하지 않고 알린다. 경로 참조로는 넣어서 에이전트가 파일로 열 수 있게 한다.
        if (bytes) void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageTooLargePath', { name: path.basename(uri.fsPath) }));
      }
      const rel = path.relative(this.d.root, uri.fsPath);
      this.pendingInsert += `${editorReference(rel.startsWith('..') || path.isAbsolute(rel) ? uri.fsPath : rel || '.')} `;
    }
    await this.open();
    this.flushInsert();
  }

  private flushInsert(): void {
    if (!this.panel || !this.webviewReady || !this.pendingInsert) return;
    const msg: ChatToWebview = { type: 'insert', text: this.pendingInsert };
    this.pendingInsert = '';
    void this.panel.webview.postMessage(msg);
  }

  private get dir(): string {
    return path.join(this.d.root, '.agent-board', 'local', 'chat');
  }

  /** 에이전트별로 쓸 모델. 채팅에서 고른 값 → agentBoard.chatModels 설정 → orchestra.json 순서다. */
  private async models(): Promise<Partial<Record<ToolId, string>>> {
    const cfg = await loadConfig(this.d.root).catch(() => undefined);
    const fromFile: Partial<Record<ToolId, string>> = { codex: cfg?.gpt.model, cursor: cfg?.cursor.model };
    const mine = this.d.models();
    const chosen = this.room?.state.models ?? {};
    return Object.fromEntries(TOOL_IDS.map((t) => [t, t in chosen ? chosen[t] : mine[t] || fromFile[t]]).filter(([, m]) => m));
  }

  private modelList(id: ChatAgentId, binary: string | undefined): Promise<ChatModelOption[]> {
    // Codex 목록은 파일 하나라 매번 읽는다: 다시 로그인하면 쓸 수 있는 모델이 바뀐다.
    let list = id === 'codex' ? undefined : this.catalog.get(id);
    if (!list) {
      list = listModels(id, binary).catch(() => []);
      // 빈 목록(로그인 전 등)은 다음에 다시 읽는다.
      void list.then((l) => l.length || this.catalog.delete(id));
      this.catalog.set(id, list);
    }
    return list;
  }

  /** 설치 여부와 모델을 다시 읽는다. 모델 목록이 늦게 오면(Cursor) 도착한 뒤 한 번 더 알린다. */
  private async detect(): Promise<void> {
    const models = await this.models();
    const paths = this.d.toolPaths();
    const binaries = await Promise.all(TOOL_IDS.map((id) => findBinary(ADAPTERS[id], paths[id])));
    const build = async (wait: boolean) =>
      Promise.all(
        TOOL_IDS.map(async (id, i) => {
          const list = this.modelList(id, binaries[i]);
          const ready = wait ? await list : await Promise.race([list, Promise.resolve(undefined)]);
          return {
            id,
            installed: !!binaries[i],
            model: models[id],
            effort: this.room?.state.efforts?.[id],
            models: ready ?? this.agents.find((a) => a.id === id)?.models ?? [],
          };
        }),
      );
    this.agents = await build(false);
    void build(true).then((agents) => {
      if (JSON.stringify(agents) === JSON.stringify(this.agents)) return;
      this.agents = agents;
      this.post();
    });
  }

  /** 에이전트의 모델을 바꾼다. undefined는 설정 파일 값으로 되돌린다. */
  async setModel(id: ChatAgentId, model: string | undefined): Promise<void> {
    const room = await this.ensureRoom();
    room.setModel(id, model);
    await this.detect();
    // 새 모델이 받지 않는 생각 깊이는 기본값으로 되돌린다(받지 않는 값을 보내면 매 턴 실패한다).
    const info = this.agents.find((a) => a.id === id);
    const effort = room.state.efforts?.[id];
    if (effort && info && !effortLevels(id, info.models.find((m) => m.id === info.model)).includes(effort)) {
      room.setEffort(id, undefined);
      await this.detect();
    }
    this.post();
  }

  /** 명령 팔레트: 에이전트와 모델을 차례로 고른다. */
  async pickModel(agent?: ChatAgentId): Promise<void> {
    await this.ensureRoom();
    const ko = this.d.locale === 'ko';
    const id =
      agent ??
      (
        await vscode.window.showQuickPick(
          this.agents.map((a) => ({ label: AGENT_NAMES[a.id], description: a.model ?? (ko ? 'CLI 기본값' : 'CLI default'), id: a.id })),
          { placeHolder: ko ? '모델을 바꿀 AI를 고르세요' : 'Choose the AI whose model to change' },
        )
      )?.id;
    if (!id) return;
    const info = this.agents.find((a) => a.id === id);
    const pick = new Promise<{ id?: string; custom?: boolean } | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { id?: string; custom?: boolean }>();
      qp.title = `${AGENT_NAMES[id]} · ${ko ? '모델' : 'Model'}`;
      qp.placeholder = ko ? '모델을 고르거나 이름을 입력하세요' : 'Choose a model or type its name';
      const base = [
        { label: ko ? 'CLI 기본값' : 'CLI default', description: ko ? 'CLI 설정을 따라요' : 'Use the CLI setting', id: '' },
        ...(info?.models ?? []).map((m) => ({ label: m.label, description: m.id, id: m.id })),
      ].map((it) => ({ ...it, picked: (info?.model ?? '') === it.id, detail: (info?.model ?? '') === it.id ? (ko ? '현재 모델' : 'Current') : undefined }));
      qp.items = base;
      qp.busy = !info?.models.length;
      // 목록에 없는 이름을 치면 그대로 쓸 수 있게 맨 위에 넣는다.
      qp.onDidChangeValue((v) => {
        const typed = v.trim();
        qp.items = typed && !base.some((b) => b.id === typed) ? [{ label: typed, description: ko ? '직접 입력' : 'Custom', id: typed, custom: true }, ...base] : base;
      });
      qp.onDidAccept(() => {
        resolve(qp.selectedItems[0]);
        qp.hide();
      });
      qp.onDidHide(() => {
        resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
    const chosen = await pick;
    if (chosen?.id === undefined) return;
    await this.setModel(id, chosen.id);
    void vscode.window.showInformationMessage(
      `${AGENT_NAMES[id]}: ${chosen.id || (ko ? 'CLI 기본값' : 'CLI default')}`,
    );
  }

  private ensureRoom(): Promise<ChatRoom> {
    this.loading ??= (async () => {
      const room = new ChatRoom({
        cwd: this.d.root,
        file: this.d.roomFile ?? path.join(this.dir, 'room.json'),
        makeAgent: (id, readOnly, sessionId, cwd) => this.makeAgent(id, readOnly, sessionId, cwd),
        checkpoint: () => snapshot(this.d.root),
        // 6단계: 쓰기 모드에서 에이전트마다 worktree(채팅방 + 에이전트)에서 일한다. 설정으로 켠다(기본 꺼짐).
        worktrees: {
          enabled: () => this.d.chatWorktrees?.() ?? false,
          prepare: async (agent) => {
            // 작업 폴더가 저장소의 하위 폴더여도 worktree는 저장소 전체다. 에이전트는 worktree 안의 같은 하위 폴더에서 일한다.
            const { top, prefix } = await this.repo();
            const wt = chatWorktreePath(this.d.root, this.roomId, agent);
            const base = await prepareWorktree(top, wt);
            return { cwd: prefix ? path.join(wt, prefix) : wt, base };
          },
          collect: (cwd, base) => collectChanges(cwd, base),
          // 반영은 저장소 작업 트리를 쓰므로 되돌리기(복원)와 겹치지 않게 복원이 끝난 뒤 한다.
          apply: async (base, changes, force) => {
            await this.workspace.idleRestore();
            // 바뀐 파일 경로는 저장소 최상위 기준이다.
            return applyChanges((await this.repo()).top, base, changes, force);
          },
        },
        // 어느 창에서든 파일 복원 중이면 에이전트 시작을 미룬다.
        beforeStart: () => this.workspace.idleRestore(),
        liveReview: {
          // 작성자가 worktree에서 일하면 그 worktree의 diff를 본다(아직 저장소에 반영 전이다).
          diff: (files, cwd) => liveDiff(cwd ?? this.d.root, files),
          // 보드의 Hook이 다음 PostToolUse 때 이 알림을 가져가 작성자 맥락에 넣는다 (outbox.ts).
          deliver: async (tool, sessionId, text) => {
            await writeOutbox(this.outboxDir, tool, sessionId, text);
          },
          // Cursor ACP 세션에서는 Hook이 돌지 않아 작업 도중 피드백을 넣을 수 없다. 넣지 않고 "다음 요청에 전달"로 표시한다.
          canDeliver: (tool, sessionId) => !(tool === 'cursor' && [...this.acps.values()].some((a) => a.host.open.has(sessionId))),
          undeliver: (tool, sessionId) => dropOutbox(this.outboxDir, tool, sessionId),
        },
        // 8단계: `@claude inbox TASK-3: …` → 그 카드에 연결된 그 에이전트의 세션에 Hook outbox로 한 번만 전달한다.
        mail: (d, from) => this.deliverMail(d, from),
        onChange: () => this.post(),
      });
      await room.load();
      await this.detect();
      this.room = room;
      // 지난번에 보내지 못했거나 보내다 멈춘 메시지함 메시지를 다시 보낸다.
      void this.retryMail().catch(() => undefined);
      // 닫히기 전이면 작업 폴더 공용 상태에 올린다. 다른 창의 되돌리기가 이 창의 진행 중인 답을 본다.
      if (!this.disposed) this.workspace.rooms.add(room);
      return room;
    })();
    return this.loading;
  }

  /** 그 에이전트의 채팅 세션을 터미널의 CLI로 이어 연다. 답하는 중이면 같은 세션에 두 곳에서 입력하게 되므로 막는다. */
  private async openTerminal(room: ChatRoom, id: ChatAgentId): Promise<void> {
    const sessionId = room.state.sessions[id];
    if (!sessionId) {
      void vscode.window.showInformationMessage(translate(this.d.locale, 'chat.openTerminalNoSession'));
      return;
    }
    if (room.state.messages.some((m) => m.from === id && (m.status === 'running' || m.status === 'queued'))) {
      void vscode.window.showInformationMessage(translate(this.d.locale, 'chat.openTerminalBusy', { agent: AGENT_NAMES[id] }));
      return;
    }
    const binary = await findBinary(ADAPTERS[id], this.d.toolPaths()[id]);
    if (!binary) {
      void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.notInstalled'));
      return;
    }
    // ACP로 만든 Cursor 세션은 일반 채팅과 따로 저장돼 `--resume`이 못 찾을 수 있다. 알리고 고르게 한다.
    if (id === 'cursor' && [...this.acps.values()].some((a) => !a.host.unsupported)) {
      const anyway = translate(this.d.locale, 'chat.openTerminalAnyway');
      const pick = await vscode.window.showWarningMessage(translate(this.d.locale, 'chat.openTerminalAcp'), { modal: true }, anyway);
      if (pick !== anyway) return;
    }
    // 확인 창이나 바이너리를 찾는 사이 답이 시작됐거나 세션이 바뀌었을 수 있다. 열기 직전에 다시 본다.
    // 이 확인과 터미널 열기 사이에는 await가 없다.
    if (this.disposed || room.state.sessions[id] !== sessionId) {
      void vscode.window.showInformationMessage(translate(this.d.locale, 'chat.openTerminalNoSession'));
      return;
    }
    if (room.state.messages.some((m) => m.from === id && (m.status === 'running' || m.status === 'queued'))) {
      void vscode.window.showInformationMessage(translate(this.d.locale, 'chat.openTerminalBusy', { agent: AGENT_NAMES[id] }));
      return;
    }
    // 세션을 만든 폴더에서 열어야 CLI가 세션을 찾는다. 채팅 worktree를 쓰면 에이전트는 worktree에서 일했다.
    resumeInTerminal(id, binary, sessionId, await this.sessionFolder(id, sessionId));
  }

  /**
   * 세션을 만든 폴더. Claude는 ~/.claude/projects/<폴더 이름의 영숫자 밖을 -로 바꾼 것>/<세션>.jsonl에 저장하므로
   * 저장소와 worktree 중 그 파일이 있는 쪽을 고른다. 그 밖의 CLI는 worktree가 있으면 worktree, 아니면 저장소.
   */
  private async sessionFolder(id: ChatAgentId, sessionId: string): Promise<string> {
    const { prefix } = await this.repo();
    const wtRoot = chatWorktreePath(this.d.root, this.roomId, id);
    const worktree = prefix ? path.join(wtRoot, prefix) : wtRoot;
    const hasWorktree = (this.d.chatWorktrees?.() ?? false) && !!(await fs.stat(worktree).catch(() => undefined))?.isDirectory();
    if (id === 'claude') {
      const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
      const owns = async (dir: string) => {
        const real = await fs.realpath(dir).catch(() => dir);
        return !!(await fs.stat(path.join(projects, real.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`)).catch(() => undefined));
      };
      if (hasWorktree && (await owns(worktree))) return worktree;
      if (await owns(this.d.root)) return this.d.root;
    }
    return hasWorktree ? worktree : this.d.root;
  }

  /**
   * Cursor 상주 ACP 프로세스. 작업 폴더마다 하나(ACP 프로세스는 띄울 때 폴더가 정해진다).
   * worktree를 쓰지 않으면 저장소 폴더 하나뿐이다. 바이너리가 바뀌면 새로 띄운다
   */
  private readonly acps = new Map<string, { binary: string; host: AcpHost }>();

  /** 8단계 메시지함(board.db의 mail 표). 처음 쓸 때 연다 */
  private agentMail?: AgentMail;

  /**
   * 메시지함 한 통을 그 카드에 연결된 그 에이전트의 세션(구현자 → 리뷰어 순)에 한 번만 전달한다.
   * board.db의 mail 표에 남기고 Hook outbox로 넣는다. 받은 역할을 돌려줘 채팅에 어디로 갔는지 보이게 한다.
   */
  private async deliverMail(d: InboxDirective, from: 'user' | ChatAgentId): Promise<{ status: 'delivered' | 'pending' | 'failed'; error?: string; role?: string }> {
    const store = new RunStore(path.join(this.d.root, '.agent-board', 'local'));
    const bindings = await store.loadSessions().catch(() => ({}) as Awaited<ReturnType<RunStore['loadSessions']>>);
    const target = inboxTarget(bindings, d);
    if (!target) return { status: 'failed', error: translate(this.d.locale, 'chat.mailNoSession', { card: d.cardId, agent: AGENT_NAMES[d.agent] }) };
    const role = Object.entries(bindings[d.cardId] ?? {}).find(([, b]) => b === target)?.[0];
    if (!AgentMail.available()) return { status: 'failed', error: translate(this.d.locale, 'chat.mailUnavailable') };
    this.agentMail ??= new AgentMail(store.localDir);
    const id = await this.agentMail.enqueue({ tool: target.tool, sessionId: target.sessionId, text: inboxText(d, from === 'user' ? 'user' : AGENT_NAMES[from]), from });
    // outbox에 쓰지 못하면 행은 pending으로 남고, 다음에 채팅을 열 때(retryMail) 다시 보낸다.
    const status = await this.agentMail
      .deliver(id, (tool, sessionId, text, mailId) => store.pushOutbox(tool, sessionId, text, mailId))
      .catch((err: Error) => ({ error: err.message }));
    if (typeof status !== 'string') return { status: 'pending', error: status.error, ...(role ? { role } : {}) };
    return { status: status === 'delivered' ? 'delivered' : 'pending', ...(role ? { role } : {}) };
  }

  private get outboxDir(): string {
    return path.join(this.d.root, '.agent-board', 'local', 'outbox');
  }

  /**
   * 보내지 못했거나(pending) 보내던 창이 멈춘(오래된 sending) 메시지를 다시 보낸다.
   * outbox에 이미 있거나 Hook이 이미 가져간 메시지는 다시 쓰지 않는다(outbox.ts). 그다음 필요 없어진 taken 기록을 지운다.
   */
  private async retryMail(): Promise<void> {
    if (!AgentMail.available()) return;
    const store = new RunStore(path.join(this.d.root, '.agent-board', 'local'));
    this.agentMail ??= new AgentMail(store.localDir);
    const mail = this.agentMail;
    for (const id of await mail.unfinished()) {
      await mail.deliver(id, (tool, sessionId, text, mailId) => store.pushOutbox(tool, sessionId, text, mailId)).catch(() => undefined);
    }
    // 아직 다시 맡을 수 있는 메시지(pending·sending)의 기록만 남긴다.
    await forgetTaken(store.outboxDir, async (id) => {
      const row = await mail.get(id);
      return !!row && (row.status === 'pending' || row.status === 'sending');
    });
  }

  private closeAcp(): void {
    for (const a of this.acps.values()) a.host.dispose();
    this.acps.clear();
  }

  private acpFor(binary: string, cwd: string): AcpHost {
    const cur = this.acps.get(cwd);
    if (cur?.binary === binary) return cur.host;
    cur?.host.dispose();
    const host = new AcpHost(binary, cwd);
    this.acps.set(cwd, { binary, host });
    this.log.info(`cursor: resident ACP process (${binary} acp) in ${cwd}`);
    return host;
  }

  /** 이 창의 채팅방 이름(worktree 경로에 쓴다). 기본 채팅은 main, 새 채팅 창은 대화 파일 이름 */
  private repoInfo?: Promise<{ top: string; prefix: string }>;
  /** 작업 폴더가 들어 있는 Git 저장소의 최상위와 하위 위치(한 번만 묻는다) */
  private repo(): Promise<{ top: string; prefix: string }> {
    this.repoInfo ??= repoTop(this.d.root).catch(() => ({ top: this.d.root, prefix: '' }));
    return this.repoInfo;
  }

  private get roomId(): string {
    return this.d.roomFile ? path.basename(this.d.roomFile, '.json') : 'main';
  }

  private async makeAgent(id: ChatAgentId, readOnly: boolean, sessionId: string | undefined, cwd = this.d.root) {
    const adapter = ADAPTERS[id];
    const binary = await findBinary(adapter, this.d.toolPaths()[id]);
    if (!binary) return undefined;
    const model = (await this.models())[id];
    const effort = this.room?.state.efforts?.[id];
    if (id === 'codex' && !readOnly) {
      const store = this.d.context.globalState;
      const key = (id: string) => `codexChatApproval.${id}`;
      return new CodexChatAgent({
        binary,
        cwd,
        // 채팅 첨부 이미지는 저장소의 .agent-board/local에 있다(worktree 밖).
        imageRoot: this.d.root,
        model,
        effort,
        sessionId,
        approvals: { has: (id) => store.get(key(id)) === true, add: (id) => store.update(key(id), true) },
      });
    }
    // 자동 판단 모드면 Claude가 안전한 작업은 스스로 허용하고 나머지만 채팅에 묻게 auto 권한 모드로 띄운다.
    const autoClaude = id === 'claude' && !readOnly && (this.room?.state.approvalMode ?? DEFAULT_APPROVAL_MODE) === 'auto';
    const write = autoClaude ? { ...WRITE_OPTIONS[id], permissionMode: 'auto' } : WRITE_OPTIONS[id];
    const options: Record<string, string> = { ...(readOnly ? (id === 'cursor' ? { mode: 'ask' } : {}) : write), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    // Smart 모드 Claude의 위험한 명령을 다시 묻는 보호 Hook: 이 저장소에 설치된 보드의 Hook 명령을 그대로 쓴다.
    const guardHook = autoClaude ? await boardHookCommand(path.join(this.d.root, '.claude', 'settings.local.json')) : undefined;
    const cli = () =>
      new CliAgent({
        id: 'coder',
        label: id,
        adapter,
        binary,
        cwd,
        readOnly,
        options,
        logDir: path.join(this.dir, 'logs'),
        sessionId,
        guardHook,
      });
    if (id !== 'cursor' || !(this.d.cursorAcp?.() ?? true)) return cli();
    const host = this.acpFor(binary, cwd);
    return new AcpAgent({
      id: 'coder',
      label: id,
      host,
      cwd,
      readOnly,
      model,
      effort,
      sessionId,
      // ACP를 지원하지 않는 CLI면 기존 headless 방식으로 보낸다. 한 번 알리고 다시 시도하지 않는다.
      fallback: () => {
        if (!this.acpFallbackLogged) {
          this.acpFallbackLogged = true;
          this.log.warn('cursor: ACP is not available, falling back to `-p` per turn');
        }
        return cli();
      },
    });
  }

  private acpFallbackLogged = false;

  async open(): Promise<void> {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    // 옆 칸(Beside)에 새 그룹을 만들면 Cursor에서 웹뷰가 엉뚱한 크기로 붙어 빈 화면이 되는 일이 있어, 보드처럼 지금 그룹에 연다.
    const title = this.d.title ?? 'AI Chat';
    const panel = vscode.window.createWebviewPanel('agentBoardChat', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      // 첨부 이미지 미리보기를 위해 채팅 이미지 폴더만 연다(저장소 전체는 열지 않는다).
      localResourceRoots: [vscode.Uri.joinPath(this.d.context.extensionUri, 'dist'), vscode.Uri.file(path.join(this.d.root, CHAT_IMAGE_DIR))],
    });
    panel.webview.html = renderWebviewHtml(panel.webview, this.d.context.extensionUri, this.d.locale, 'chat', title);
    panel.webview.onDidReceiveMessage((msg: ChatToExtension) =>
      this.handle(msg).catch((err: Error) => {
        this.log.error(`${msg.type}: ${err.stack ?? err.message}`);
        void vscode.window.showErrorMessage(`Agent Board: ${err.message}`);
      }),
    );
    this.log.info(`panel opened (${vscode.env.appName} ${vscode.version})`);
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.webviewReady = false;
      // 기본 탭은 닫아도 정리(dispose)되지 않으므로 여기서 그 방의 진행·대기 중인 답을 멈춘다.
      // 보이지 않는 탭에서 에이전트가 계속 파일을 고치거나, 복원 대기 뒤에 뒤늦게 시작하지 않게 한다. 새 채팅 탭은 onClosed에서 정리된다.
      this.room?.stop();
      // 창을 닫으면 상주 프로세스도 끝낸다. 다시 열면 다음 요청 때 새로 띄워 세션을 불러온다.
      this.closeAcp();
      this.d.onClosed?.();
    });
    this.panel = panel;
    await this.ensureRoom();
  }

  private post(): void {
    if (!this.panel || !this.room) return;
    const msg: ChatToWebview = {
      type: 'state',
      state: this.room.state,
      agents: this.agents,
      locale: this.d.locale,
      cwd: this.d.root,
      imageBase: this.panel.webview.asWebviewUri(vscode.Uri.file(this.d.root)).toString(),
    };
    void this.panel.webview.postMessage(msg);
  }

  async handle(msg: ChatToExtension): Promise<void> {
    if (msg.type === 'diag') {
      if (/error|rejection/.test(msg.message)) this.log.error(`webview ${msg.message}`);
      else this.log.info(`webview ${msg.message}`);
      return;
    }
    if (msg.type === 'newChat') {
      this.d.newChat?.();
      return;
    }
    const room = await this.ensureRoom();
    // 대화를 불러오는 사이 창이 닫혔으면 아무것도 시작하지 않는다(닫힌 창에서 에이전트가 도는 일을 막는다).
    if (this.disposed || !this.panel) return;
    switch (msg.type) {
      case 'ready':
        this.webviewReady = true;
        this.flushInsert();
        await this.detect();
        break;
      case 'send':
        // 확인 후에는 파일 복원이 끝나고 나서 새 에이전트 실행을 시작한다.
        // 어느 창에서든 복원 중이면 끝난 뒤에 시작한다. 기다리는 사이 창이 닫혔으면 보내지 않는다.
        await this.workspace.idleRestore();
        if (this.disposed || !this.panel) {
          // 입력창은 이미 비워졌다. 쓴 내용을 잃지 않게 알리고 복사할 수 있게 한다.
          const copy = translate(this.d.locale, 'chat.notSentCopy');
          void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.notSent'), copy).then((pick) => {
            if (pick === copy) void vscode.env.clipboard.writeText(msg.text);
          });
          return;
        }
        // `@claude inbox TASK-5: …` 줄은 room.send가 나눠, 채팅 밖 세션으로 한 번만 보내고(board.db mail) 상태를 남긴다.
        room.send(msg.text, msg.agent);
        break;
      case 'select':
        room.setSelected(msg.agent);
        break;
      case 'allowEdits':
        room.setAllowEdits(msg.on);
        break;
      case 'approvalMode':
        if (APPROVAL_MODES.includes(msg.mode)) room.setApprovalMode(msg.mode);
        break;
      case 'chatMode':
        if (CHAT_MODES.includes(msg.mode)) room.setChatMode(msg.mode);
        break;
      case 'runPlan':
        await this.workspace.idleRestore();
        room.runPlan(msg.id, translate(this.d.locale, 'chat.runPlanText'));
        break;
      case 'parallel':
        room.setParallel(msg.on);
        break;
      case 'liveReview':
        room.setLiveReview(msg.on, msg.reviewer);
        break;
      case 'stop':
        room.stop(msg.id);
        break;
      case 'clear': {
        // 대화를 지우고 진행 중인 답을 멈추므로, 지울 대화가 있으면 먼저 묻는다(/clear를 실수로 보내도 잃지 않게).
        if (room.state.messages.length) {
          const running = room.state.messages.some((m) => m.status === 'running' || m.status === 'queued');
          const ok = translate(this.d.locale, 'chat.clearOk');
          const pick = await vscode.window.showWarningMessage(
            translate(this.d.locale, running ? 'chat.clearAskRunning' : 'chat.clearAsk'),
            { modal: true },
            ok,
          );
          if (pick !== ok) break;
        }
        await room.clear();
        break;
      }
      case 'model':
        await this.setModel(msg.agent, msg.model);
        break;
      case 'effort':
        if (msg.effort === '' || isEffort(msg.effort)) {
          room.setEffort(msg.agent, msg.effort || undefined);
          await this.detect();
        }
        break;
      case 'openTerminal':
        await this.openTerminal(room, msg.agent);
        break;
      case 'resolveWorktree':
        await room.resolveWorktree(msg.id, msg.action);
        break;
      case 'answerPermission':
        room.answerPermission(msg.id, msg.permissionId, msg.optionId);
        break;
      case 'customModel': {
        const ko = this.d.locale === 'ko';
        const value = await vscode.window.showInputBox({
          title: `${AGENT_NAMES[msg.agent]} · ${ko ? '모델 이름' : 'Model name'}`,
          prompt: ko ? 'CLI의 --model 에 그대로 넘길 이름이에요' : 'Passed as-is to the CLI --model flag',
          value: this.agents.find((a) => a.id === msg.agent)?.model ?? '',
        });
        if (value !== undefined) await this.setModel(msg.agent, value);
        break;
      }
      case 'continueHandoff':
        // 파일 복원 중이면 끝난 뒤에 이어 간다(복원하는 작업 트리에서 에이전트가 고치지 않게). 그사이 창이 닫혔으면 하지 않는다.
        await this.workspace.idleRestore();
        // 기본 탭은 닫아도 정리(dispose)되지 않으므로 패널이 남아 있는지도 본다.
        if (this.disposed || !this.panel) return;
        await room.continueHandoff(msg.id);
        break;
      case 'rewind':
        await this.rewind(room, msg.id);
        break;
      case 'pasteClipboardImage': {
        const bytes = await readClipboardImage();
        if (bytes && bytes.length <= MAX_IMAGE_BYTES) await this.insertImage('screenshot', 'png', bytes);
        return;
      }
      case 'attachEditor':
        // 편집기에서 고른 영역이 있으면 그 참조를, 없으면 Finder를 연다.
        await this.addSelectionToChat(this.lastEditor, true);
        return;
      case 'pickFiles':
        await this.pickFilesToChat(this.lastEditor?.document.uri);
        return;
      case 'attachImage': {
        if (!Object.hasOwn(IMAGE_MIMES, msg.mime) || typeof msg.data !== 'string' || typeof msg.name !== 'string') {
          void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageUnsupported'));
          return;
        }
        if (msg.data.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) {
          void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageTooLarge'));
          return;
        }
        const bytes = Buffer.from(msg.data, 'base64');
        if (bytes.length > MAX_IMAGE_BYTES) {
          void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageTooLarge'));
          return;
        }
        if (bytes.toString('base64') !== msg.data) {
          void vscode.window.showWarningMessage(translate(this.d.locale, 'chat.imageUnsupported'));
          return;
        }
        await this.insertImage(msg.name, IMAGE_MIMES[msg.mime]!, bytes);
        return;
      }
      case 'openFile': {
        if (typeof msg.path !== 'string' || !msg.path) break;
        const file = path.resolve(this.d.root, msg.path);
        // AI 답 속 링크가 작업 폴더 밖 파일(예: ~/.ssh)을 가리키면 열기 전에 묻는다.
        const rel = path.relative(this.d.root, file);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          const open = translate(this.d.locale, 'chat.openOutsideConfirm');
          const pick = await vscode.window.showWarningMessage(translate(this.d.locale, 'chat.openOutside', { path: file }), { modal: true }, open);
          if (pick !== open) break;
        }
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, viewColumn: vscode.ViewColumn.One });
        break;
      }
      case 'openChatDiff': {
        const reply = room.state.messages.find((m) => m.id === msg.id && m.from !== 'user');
        if (!reply?.changes?.includes(msg.path)) return;
        this.chatDiff ??= new ChatDiff(this.d.root, this.d.locale);
        await this.chatDiff.open(msg.path, reply.checkpoint?.tree);
        return;
      }
    }
    this.post();
  }
}
