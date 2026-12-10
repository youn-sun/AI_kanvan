import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { obj, str, totalTokens } from '../adapters/types';
import { ASK_WAIT_MS, ALLOW_ONCE, REJECT_ONCE } from '../runner/permissionAsk';
import { envWithBinary } from '../runner/tools';
import { AcpConnection, guardRequest, progressLine } from './acp';
import type { Effort } from '../shared/chat';
import { AbortedError, AgentError, workspaceImages, type Agent, type AgentReply, type SendOptions } from './agents';

const ALLOW_IN_PROJECT = 'codex_allow_in_project';
const ONCE = { id: ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' };
const ALWAYS = { id: ALLOW_IN_PROJECT, name: 'Always allow in this project chat', kind: 'allow_always' };
const DENY = { id: REJECT_ONCE, name: 'Deny', kind: 'reject_once' };

type Json = Record<string, unknown>;
type TurnResult = { status: string; error?: string };

export interface CodexChatApprovals {
  has(key: string): boolean;
  add(key: string): PromiseLike<void>;
}

interface CodexChatOptions {
  binary: string;
  cwd: string;
  /** 채팅 첨부 이미지의 기준 폴더. 에이전트가 worktree에서 일해도 이미지는 저장소에 있다. 없으면 cwd */
  imageRoot?: string;
  model?: string;
  /** 생각 깊이. 턴마다 turn/start에 넘긴다 */
  effort?: Effort;
  sessionId?: string;
  approvals: CodexChatApprovals;
  spawnServer?: () => ChildProcessWithoutNullStreams;
}

/** 작업 폴더 안의 파일 변경인지. 밖을 건드리는 변경은 승인 모드가 자동으로 넘기지 않게 종류를 비운다. */
function fileChangeInside(root: string, params: Json): boolean {
  const changes = Array.isArray(params.changes) ? params.changes : [];
  const files = changes.flatMap((change) => {
    const file = str(obj(change).path);
    return file ? [file] : [];
  });
  return files.every((file) => {
    const relative = path.relative(root, path.resolve(root, file));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

/** 저장한 승인은 현재 프로젝트의 정확히 같은 명령에만 적용한다. */
async function approvalKey(root: string, params: Json): Promise<string | undefined> {
  const command = str(params.command);
  const cwd = str(params.cwd);
  if (!command?.trim() || !cwd || !path.isAbsolute(cwd) || params.networkApprovalContext || params.additionalPermissions ||
      (Array.isArray(params.proposedNetworkPolicyAmendments) && params.proposedNetworkPolicyAmendments.length > 0)) return undefined;
  const real = await fs.realpath(cwd).catch(() => undefined);
  if (!real) return undefined;
  const relative = path.relative(root, real);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
  return createHash('sha256').update(JSON.stringify([root, real, command])).digest('hex');
}

/** 쓰기 모드의 Codex 채팅 턴. app-server가 권한을 물으면 기존 채팅 버튼으로 답한다. */
export class CodexChatAgent implements Agent {
  readonly id = 'coder' as const;
  readonly label = 'codex';
  readonly canReadFiles = true;
  readonly model?: string;

  constructor(private readonly o: CodexChatOptions) {
    this.model = o.model;
  }

  private async answerApproval(method: string, params: Json, root: string, opts: SendOptions, signal: AbortSignal): Promise<Json> {
    // 별도 파일시스템·네트워크 권한 부여는 이 채팅의 명령 승인 범위 밖이다.
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : undefined;
    const supports = (decision: string) => !available || available.includes(decision);
    const deny = { decision: supports('decline') ? 'decline' : 'cancel' };
    if (signal.aborted || !supports('accept') || !opts.onPermission) return deny;

    const scope = AbortSignal.any([signal, AbortSignal.timeout(ASK_WAIT_MS)]);
    const key = method === 'item/commandExecution/requestApproval' ? await approvalKey(root, params) : undefined;
    if (scope.aborted) return deny;
    if (key && this.o.approvals.has(key)) return { decision: 'accept' };

    const network = obj(params.networkApprovalContext);
    const host = str(network.host);
    const command = str(params.command);
    const title = host ? `Network access: ${host}` : (command ?? 'File change');
    const extra = params.additionalPermissions ? JSON.stringify(params.additionalPermissions, null, 2) : undefined;
    const detail = [str(params.cwd) ?? str(params.grantRoot), extra, str(params.reason)].filter(Boolean);
    const options = key ? [ONCE, ALWAYS, DENY] : [ONCE, DENY];
    // 종류: 작업 폴더 안 파일 변경은 edit, 명령은 execute, 네트워크는 fetch. 채팅 기본 모드(파일 수정은 자동)가 edit만 버튼을 건너뛴다.
    // 폴더 밖 파일 변경과 추가 권한이 붙은 요청은 종류를 비워 항상 묻는다.
    const fileEdit = method === 'item/fileChange/requestApproval' && fileChangeInside(root, params);
    const kind = extra ? undefined : host ? 'fetch' : fileEdit ? 'edit' : method === 'item/fileChange/requestApproval' ? undefined : 'execute';
    // 폴더 밖 파일 변경·추가 권한이 붙은 요청은 어느 자동 모드에서도 묻는다.
    const outside = !!extra || (method === 'item/fileChange/requestApproval' && !fileEdit);
    const answer = await opts.onPermission(
      { title: [title, ...detail].join('\n'), options, ...(kind ? { kind } : {}), ...(outside ? { outside } : {}), ...(command && kind === 'execute' ? { command } : {}) },
      scope,
    );
    if (scope.aborted) return deny;
    if (answer === ALLOW_ONCE) return { decision: 'accept' };
    if (answer !== ALLOW_IN_PROJECT || !key) return deny;
    await this.o.approvals.add(key);
    return scope.aborted ? deny : { decision: 'accept' };
  }

  async send(prompt: string, opts: SendOptions): Promise<AgentReply> {
    if (opts.signal?.aborted) throw new AbortedError();
    const root = await fs.realpath(this.o.cwd);
    const imageRoot = this.o.imageRoot ? await fs.realpath(this.o.imageRoot) : root;
    const images = (await workspaceImages(imageRoot, opts.images ?? [])).map((image) => path.resolve(imageRoot, image));
    if (opts.signal?.aborted) throw new AbortedError();

    const child = this.o.spawnServer?.() ?? spawn(this.o.binary, ['app-server'], {
      cwd: root,
      env: envWithBinary(this.o.binary, {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lifetime = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, lifetime.signal]) : lifetime.signal;
    const deadline = Date.now() + opts.timeoutMs;
    const guard = <T>(promise: Promise<T>) => guardRequest(promise, opts.signal, deadline);
    let threadId: string | undefined;
    let turnId: string | undefined;
    let submitted = false;
    let approvals = Promise.resolve<Json | undefined>(undefined);
    let sessionTokens: number | undefined;
    const messages: string[] = [];
    const paths = new Set<string>();
    const rpc = new AcpConnection(child, async (method, params) => {
      if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(method)) {
        return undefined;
      }
      if (!submitted || !threadId || params.threadId !== threadId || (turnId && params.turnId !== turnId)) {
        return method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'cancel' };
      }
      // 한 턴에 여러 승인 요청이 와도 앞 버튼을 덮어쓰지 않는다.
      approvals = approvals.catch(() => undefined).then(() => this.answerApproval(method, params, root, opts, signal));
      return approvals;
    }, 'Codex app-server');

    let finish!: (value: TurnResult) => void;
    const completed = new Promise<TurnResult>((resolve) => { finish = resolve; });
    child.once('exit', () => finish({ status: 'failed', error: 'Codex app-server exited before the reply finished' }));
    child.once('error', (error) => finish({ status: 'failed', error: error.message }));
    const unlisten = rpc.listen((method, params) => {
      if (!submitted || params.threadId !== threadId || (turnId && params.turnId && params.turnId !== turnId)) return;
      if (method === 'turn/started' || method === 'turn/completed') {
        const turn = obj(params.turn);
        if (turnId && turn.id !== turnId) return;
        turnId ??= str(turn.id);
        if (method === 'turn/completed') {
          finish({ status: str(turn.status) ?? 'failed', error: str(obj(turn.error).message) });
        }
        return;
      }
      if (method === 'thread/tokenUsage/updated') {
        const total = obj(obj(params.tokenUsage).total);
        sessionTokens = typeof total.totalTokens === 'number' ? total.totalTokens : totalTokens(total.inputTokens, total.outputTokens);
        return;
      }
      const item = obj(params.item);
      if (method === 'item/completed' && item.type === 'agentMessage') {
        const draft = str(item.text)?.trim();
        if (draft) {
          messages.push(draft);
          opts.onLine?.(progressLine({ draft }));
        }
      }
      if (method === 'item/started' && item.type === 'commandExecution') opts.onLine?.(progressLine({ activity: `$ ${str(item.command) ?? ''}` }));
      if (item.type === 'fileChange' && (method === 'item/started' || (method === 'item/completed' && item.status === 'completed'))) {
        const changed = (Array.isArray(item.changes) ? item.changes : []).flatMap((change) => {
          const file = str(obj(change).path);
          if (!file) return [];
          const relative = path.relative(root, path.resolve(root, file));
          return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) ? [relative] : [];
        });
        if (changed.length && method === 'item/started') opts.onLine?.(progressLine({ activity: `Edit ${changed.join(', ')}` }));
        if (changed.length && method === 'item/completed') {
          for (const file of changed) paths.add(file);
          opts.onFiles?.(changed);
        }
      }
    });

    try {
      await guard(rpc.request('initialize', {
        clientInfo: { name: 'agent_board', version: '0.0.1' },
        // 명령에 추가 권한이 붙는 경우에는 승인 UI에 표시하고 반복 허용을 제안하지 않는다.
        capabilities: { experimentalApi: true },
      }, 15_000));
      rpc.notify('initialized');
      // on-request: 샌드박스 안에서 되는 명령은 묻지 않고, 샌드박스 밖이 필요할 때만 채팅에서 묻는다(사용자가 고른 빈도).
      const options = { cwd: root, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', ...(this.model ? { model: this.model } : {}) };
      const res = this.o.sessionId
        ? await guard(rpc.request('thread/resume', { ...options, threadId: this.o.sessionId, excludeTurns: true }))
        : await guard(rpc.request('thread/start', options));
      threadId = str(obj(res.thread).id);
      if (!threadId) throw new AgentError('Codex app-server returned no thread ID', false);
      if (opts.signal?.aborted) throw new AbortedError();
      if (Date.now() >= deadline) throw new AgentError('Codex timed out before the prompt was sent', true);
      opts.onSession?.(threadId);
      if (opts.signal?.aborted) throw new AbortedError();

      const input = [{ type: 'text', text: prompt }, ...images.map((image) => ({ type: 'localImage', path: image }))];
      submitted = true;
      const started = await guard(rpc.request('turn/start', { threadId, input, ...(this.o.effort ? { effort: this.o.effort } : {}) }));
      turnId ??= str(obj(started.turn).id);
      const result = await guard(completed);
      if (result.status === 'interrupted') throw new AbortedError();
      if (result.status !== 'completed') throw new AgentError(result.error ?? 'Codex turn failed', false);
      if (!messages.length) throw new AgentError('Codex returned an empty reply', false);
      return { text: messages.join('\n\n'), sessionId: threadId, changes: [...paths], ...(sessionTokens === undefined ? {} : { usage: { sessionTokens } }) };
    } catch (err) {
      lifetime.abort();
      if (opts.signal?.aborted || Date.now() >= deadline) {
        if (threadId && turnId) await rpc.request('turn/interrupt', { threadId, turnId }, 1000).catch(() => undefined);
        if (opts.signal?.aborted) throw new AbortedError();
      }
      // 보낸 요청은 이미 작업을 시작했을 수 있다.
      if (submitted && err instanceof Error) throw Object.assign(err, { noReset: true });
      throw err;
    } finally {
      lifetime.abort();
      unlisten();
      rpc.kill();
    }
  }
}
