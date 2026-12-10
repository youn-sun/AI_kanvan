// 오케스트레이션 참여자 클라이언트: 요청을 보내고 응답을 받는다.
// CLI 에이전트(Codex·Cursor·Claude Code)는 세션 ID로 대화를 이어 가고, OpenAI API는 previous_response_id로 잇는다.

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Adapter } from '../adapters/types';
import type { AgentUsage } from '../core/runs';
import type { ToolId } from '../core/types';
import { ASK_ENV, ASK_WAIT_MS, GUARD_ENV, GUARD_OPTIONS, REQUEST_SUFFIX, answerFile, askOptions, guardSettings, type AskTool } from '../runner/permissionAsk';
import { spawnAgent } from '../runner/process';
import { envWithBinary } from '../runner/tools';
import { pathExists } from '../storage/fsutil';
import { lineActivity } from './activity';

export type Speaker = 'user' | 'orchestrator' | 'gpt' | 'cursor' | 'coder';
export type AgentId = 'gpt' | 'cursor' | 'coder';

export interface SendOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** 작업 폴더 기준의 채팅 첨부 경로 */
  images?: string[];
  /** CLI stdout 원문 한 줄. 진행 상황 표시에 쓴다. */
  onLine?: (line: string) => void;
  /** 실행 중 파일을 고칠 때마다 (실시간 리뷰가 diff를 볼 시점) */
  onFiles?: (files: string[]) => void;
  /** 세션 ID를 알게 되면. 실행 중인 세션에 Hook으로 피드백을 넣을 때 쓴다 */
  onSession?: (sessionId: string) => void;
  /** 에이전트가 도구 실행 권한을 물으면 고른 선택지 ID를 돌려준다. undefined면 취소 */
  onPermission?: (req: PermissionRequest, signal?: AbortSignal) => Promise<string | undefined>;
}

/** 설정·저장소 내부라 자동으로 고치게 두지 않는 폴더 */
const PROTECTED_DIRS = new Set(['.git', '.claude', '.codex', '.cursor']);

/**
 * 파일 요청이 작업 폴더 밖(또는 보호 폴더)을 건드리는지. 경로를 하나도 모르면 밖으로 본다(자동 허용하지 않는다).
 * cwd와 그 실제 경로(realCwd) 어느 쪽에 대해 안쪽이면 안으로 본다(macOS의 /tmp → /private/tmp 같은 링크).
 */
export function filesOutside(cwd: string, paths: string[], realCwd = cwd): boolean {
  const list = paths.filter((p) => typeof p === 'string' && p.length > 0);
  if (!list.length) return true;
  const insideOf = (root: string, p: string) => {
    const rel = path.relative(root, path.resolve(root, p));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    return !rel.split(/[\\/]/).some((seg) => PROTECTED_DIRS.has(seg.toLowerCase()));
  };
  return list.some((p) => !insideOf(cwd, p) && !insideOf(realCwd, p));
}

export interface PermissionRequest {
  /** 예: "Edit src/a.ts" */
  title: string;
  /** kind: allow_once · allow_always · reject_once · reject_always */
  options: { id: string; name: string; kind: string }[];
  /**
   * 무엇을 하려는지(ACP ToolKind 기준): read · edit · delete · move · search · execute · fetch · other.
   * 채팅의 승인 모드가 이것으로 자동 허용 여부를 정한다. 모르면 비워 둔다(항상 묻는다)
   */
  kind?: string;
  /**
   * 작업 폴더 밖(또는 .git·.claude 설정)을 건드리는 파일 요청이거나, 대상을 알 수 없는 파일 요청.
   * 승인 모드가 파일 작업을 자동으로 허용해도 이런 요청은 사람에게 묻는다
   */
  outside?: boolean;
  /** Smart 모드 보호가 붙잡은 위험한 명령. 이미 auto 판단을 지났으므로 No break가 아니면 자동 허용하지 않는다 */
  risky?: boolean;
  /** 셸 명령 요청의 명령 원문(화면 제목은 잘릴 수 있다). Smart 모드가 이것으로 읽기 전용 명령을 가린다 */
  command?: string;
}

export interface AgentReply {
  text: string;
  sessionId?: string;
  /** 에이전트가 고쳤다고 알린 파일 */
  changes: string[];
  usage?: AgentUsage;
}

export interface Agent {
  readonly id: AgentId;
  /** 사람에게 보여 줄 이름. 예: "GPT (codex)" */
  readonly label: string;
  /** 작업 폴더의 파일을 직접 읽을 수 있는지. 못 읽으면 오케스트레이터가 내용을 붙여 보낸다. */
  readonly canReadFiles: boolean;
  /** 쓰는 모델. 없으면 CLI·API 기본값 */
  readonly model?: string;
  send(prompt: string, opts: SendOptions): Promise<AgentReply>;
}

/** 네이티브 이미지 첨부는 작업 폴더 안의 일반 파일만 사용할 수 있다. */
export async function workspaceImages(cwd: string, images: readonly string[]): Promise<string[]> {
  if (!images.length) return [];
  const root = await fs.realpath(cwd);
  const paths = await Promise.all(images.map(async (image) => {
    const absolute = path.resolve(root, image);
    if (!absolute.startsWith(root + path.sep)) return undefined;
    const real = await fs.realpath(absolute).catch(() => undefined);
    return real === absolute && (await fs.stat(absolute).catch(() => undefined))?.isFile() ? image : undefined;
  }));
  return paths.filter((image): image is string => image !== undefined);
}

/** Claude Code 도구 이름 → 권한 요청 종류(ACP ToolKind 기준). 모르면 undefined(항상 묻는다) */
export function toolKind(toolName: unknown): string | undefined {
  if (typeof toolName !== 'string') return undefined;
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return 'edit';
  if (['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'].includes(toolName)) return 'read';
  if (toolName === 'Bash') return 'execute';
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'fetch';
  return undefined;
}

/** 다시 시도해도 되는 실패(시간 초과, 일시적 네트워크·서버 오류)인지 표시한다. */
export class AgentError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  signal?: AbortSignal;
  onRetry?: (attempt: number, err: unknown) => void;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 재시도할 수 있는 실패만 지수 백오프로 다시 시도한다. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw new AbortedError();
    try {
      return await fn(attempt);
    } catch (err) {
      const retryable = err instanceof AgentError && err.retryable;
      if (!retryable || attempt >= opts.retries || opts.signal?.aborted) throw err;
      opts.onRetry?.(attempt + 1, err);
      await sleep(opts.baseDelayMs * 2 ** attempt, opts.signal);
    }
  }
}

/** 요청 자체가 잘못된 실패(모델 없음, 인증 실패 등 4xx)는 다시 시도해도 같으므로 false. 429는 일시적이다. */
export function isTransient(message: string): boolean {
  if (/"status"\s*:\s*4(?!29)\d\d|\bHTTP 4(?!29)\d\d\b/.test(message)) return false;
  return !/model_not_found|invalid_request|unauthori[sz]ed|not logged in|login required|authentication/i.test(message);
}

export interface CliAgentOptions {
  id: AgentId;
  label: string;
  adapter: Adapter;
  binary: string;
  cwd: string;
  readOnly: boolean;
  options?: Record<string, string>;
  /** stdout 원문을 남길 폴더 */
  logDir: string;
  /** 이어 갈 기존 세션 */
  sessionId?: string;
  /** Codex의 권한 요청도 채팅에서 묻는다(보드의 Codex PermissionRequest Hook이 설치돼 있을 때) */
  askCodex?: boolean;
  /** Smart(auto) 모드 Claude의 위험한 명령을 채팅에 다시 묻는 보호 Hook 명령(보드의 Hook 명령). 없으면 보호하지 않는다 */
  guardHook?: string;
}

/** 어댑터의 headless 실행을 한 번의 요청·응답으로 감싼다. 두 번째 요청부터는 같은 세션을 이어 간다. */
export class CliAgent implements Agent {
  readonly id: AgentId;
  readonly label: string;
  readonly canReadFiles = true;
  readonly model?: string;
  sessionId?: string;
  private calls = 0;

  constructor(private readonly o: CliAgentOptions) {
    this.id = o.id;
    this.label = o.label;
    this.model = o.options?.model || undefined;
    this.sessionId = o.sessionId;
  }

  /** 이번 실행의 권한 요청 폴더를 만들고 감시한다. Hook이 쓴 요청마다 사람에게 묻고 답 파일을 쓴다 */
  private async watchPermissions(onPermission: NonNullable<SendOptions['onPermission']>, tool: AskTool = 'claude'): Promise<{ dir: string; close: () => Promise<void> }> {
    const dir = path.join(path.dirname(this.o.logDir), 'permissions', randomUUID());
    await fs.mkdir(dir, { recursive: true });
    const seen = new Set<string>();
    const answer = async (file: string) => {
      const id = file.slice(0, -REQUEST_SUFFIX.length);
      if (!/^[a-zA-Z0-9-]{1,100}$/.test(id)) return;
      const req = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8')) as { id: string; title: string; guard?: boolean; input?: { tool_name?: unknown; tool_input?: Record<string, unknown> } };
      if (req.id !== id || typeof req.title !== 'string') return;
      const kind = toolKind(req.input?.tool_name);
      // 파일 요청은 대상 경로가 작업 폴더 안일 때만 자동 허용될 수 있다(Claude는 주로 폴더 밖·보호 파일일 때 묻는다).
      const ti = req.input?.tool_input ?? {};
      const targets = [ti.file_path, ti.notebook_path, ti.path].filter((v): v is string => typeof v === 'string');
      const outside = kind && kind !== 'execute' && kind !== 'fetch' ? filesOutside(this.o.cwd, targets, await fs.realpath(this.o.cwd).catch(() => this.o.cwd)) : false;
      // Hook이 요청 파일을 지우면(답을 포기함: 시간 초과나 Claude 종료) 그 버튼을 바로 거두고 다음 요청으로 넘어간다.
      // ASK_WAIT_MS도 함께 건다(요청 파일 확인이 늦어도 버튼이 남지 않게).
      const gone = new AbortController();
      withdrawn.set(file, gone);
      try {
        const optionId = await onPermission(
          { title: req.title, options: req.guard ? GUARD_OPTIONS : askOptions(tool), ...(req.guard ? { risky: true } : {}), ...(kind ? { kind } : {}), ...(outside ? { outside } : {}), ...(typeof ti.command === 'string' ? { command: ti.command } : {}) },
          AbortSignal.any([gone.signal, AbortSignal.timeout(ASK_WAIT_MS)]),
        );
        // 거둔 요청이나 그사이 사라진 요청에는 답 파일을 쓰지 않는다(아무도 읽지 않아 남는다).
        if (gone.signal.aborted || !(await pathExists(path.join(dir, file)))) return;
        const tmp = path.join(dir, `.${id}.answer.tmp`);
        const out = path.join(dir, answerFile(id));
        await fs.writeFile(tmp, JSON.stringify({ optionId }));
        await fs.rename(tmp, out);
        // 쓰는 사이 Hook이 포기하고 요청을 지웠으면 읽을 곳이 없으니 답도 치운다.
        // (Hook이 답을 읽었다면 Hook이 요청·답을 함께 지우므로, 여기서 지워도 잃는 것이 없다.)
        if (!(await pathExists(path.join(dir, file)))) await fs.rm(out, { force: true });
      } finally {
        withdrawn.delete(file);
      }
    };
    /** 지금 묻고 있는 요청 파일 → 거둘 때 쓰는 신호 */
    const withdrawn = new Map<string, AbortController>();
    // 동시에 온 요청(병렬 도구 호출)은 하나씩 묻는다. 채팅은 한 답에 질문 하나만 띄우고, 새 질문이 오면 앞 질문을 취소하기 때문이다.
    let queue: Promise<void> = Promise.resolve();
    const scan = async () => {
      const files = (await fs.readdir(dir).catch(() => [] as string[])).sort();
      // 묻는 중인데 Hook이 지운 요청은 거둔다.
      for (const [file, gone] of withdrawn) if (!files.includes(file)) gone.abort();
      for (const file of files) {
        if (!file.endsWith(REQUEST_SUFFIX) || seen.has(file)) continue;
        seen.add(file);
        // 실행이 끝난 뒤의 답은 쓸 곳이 없다(폴더가 지워짐). 무시한다.
        queue = queue.then(() => answer(file)).catch(() => undefined);
      }
    };
    const timer = setInterval(() => void scan(), 250);
    return {
      dir,
      close: async () => {
        clearInterval(timer);
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  async send(prompt: string, opts: SendOptions): Promise<AgentReply> {
    if (opts.signal?.aborted) throw new AbortedError();
    const { adapter } = this.o;
    const images = opts.images?.length ? await workspaceImages(this.o.cwd, opts.images) : undefined;
    if (opts.signal?.aborted) throw new AbortedError();
    // 채팅처럼 사람이 답할 수 있으면 권한 요청을 Hook으로 받아 묻는다(permissionAsk). 읽기 전용이면 묻지 않는다.
    // Claude는 항상, Codex는 이 작업 폴더에 보드의 PermissionRequest Hook이 설치돼 있을 때만(askCodex) 묻는다.
    const askTool = adapter.id === 'claude' || (adapter.id === 'codex' && this.o.askCodex) ? adapter.id : undefined;
    const canAsk = !!opts.onPermission && !this.o.readOnly && !!askTool;
    // auto 권한 모드는 사용자가 시킨 일이면 위험해도 실행한다. 위험한 명령은 PreToolUse Hook으로 채팅에 다시 묻는다.
    const guard = canAsk && adapter.id === 'claude' && this.o.options?.permissionMode === 'auto' && !!this.o.guardHook;
    const launch = adapter.buildLaunch({
      prompt,
      cwd: this.o.cwd,
      readOnly: this.o.readOnly,
      resumeSessionId: this.sessionId,
      newSessionId: this.sessionId ? undefined : randomUUID(),
      addDirs: [],
      images,
      // codex exec는 기본으로 승인을 묻지 않는다. 물을 수 있을 때만 승인 정책을 on-request로 켜 Hook이 받게 한다.
      options:
        canAsk && adapter.id === 'codex'
          ? { ...this.o.options, approval: 'on-request' }
          : guard
            ? { ...this.o.options, settings: guardSettings(this.o.guardHook!) }
            : this.o.options,
    });
    if (launch.presetSessionId) this.sessionId = launch.presetSessionId;
    if (this.sessionId) opts.onSession?.(this.sessionId);

    let text: string | undefined;
    let failure: string | undefined;
    let worked = false;
    let usage: AgentUsage | undefined;
    const changes = new Set<string>();
    // 채팅처럼 사람이 답할 수 있으면 Claude의 권한 요청을 Hook으로 받아 묻는다(permissionAsk). 읽기 전용이면 묻지 않고 거절된다.
    const ask = canAsk && askTool ? await this.watchPermissions(opts.onPermission!, askTool) : undefined;
    if (opts.signal?.aborted) {
      await ask?.close();
      throw new AbortedError();
    }
    const proc = await spawnAgent({
      command: this.o.binary,
      args: launch.args,
      cwd: this.o.cwd,
      env: envWithBinary(this.o.binary, ask ? { [ASK_ENV]: ask.dir, ...(guard ? { [GUARD_ENV]: '1' } : {}) } : {}),
      logFile: path.join(this.o.logDir, `${this.o.adapter.id}-${Date.now()}-${++this.calls}.jsonl`),
      onLine: (line) => {
        opts.onLine?.(line);
        // 도구 사용(명령 실행·파일 읽기 등)이 보이면 이 턴은 일을 시작했다.
        if (!worked && lineActivity(adapter.id as ToolId, line).activity) worked = true;
        for (const e of adapter.parseStreamLine(line)) {
          if (e.sessionId && e.sessionId !== this.sessionId) {
            this.sessionId = e.sessionId;
            opts.onSession?.(e.sessionId);
          }
          const p = e.payload ?? {};
          if (e.type === 'response.completed' && p.summary?.trim()) text = p.summary.trim();
          if (p.usage) usage = p.usage;
          if (e.type === 'run.failed') failure = p.error ?? 'failed';
          // 도구를 쓰거나 파일을 고쳤으면 이 턴은 실제로 일을 했다(실패해도 같은 요청을 새 세션으로 다시 보내지 않는다).
          if (e.type === 'tool.used' || e.type === 'file.changed') worked = true;
          if (e.type === 'file.changed' && p.changes?.length) {
            for (const c of p.changes) changes.add(c);
            opts.onFiles?.(p.changes);
          }
        }
      },
    }).catch(async (err: Error) => {
      await ask?.close();
      throw new AgentError(`${this.label}: cannot start ${this.o.binary}: ${err.message}`, false);
    });

    let timedOut = false;
    let aborted = false;
    // 멈추기: SIGINT → SIGTERM으로도 안 끝나면 SIGKILL. 그 뒤에도 출력이 닫히지 않으면(에이전트가 띄운 개발 서버 같은
    // 손자 프로세스가 출력을 붙잡음) 잠시 뒤 기다리기를 그만둔다. 그러지 않으면 답이 계속 "작업 중"으로 남는다.
    let giveUp!: (v: Awaited<typeof proc.exited>) => void;
    const gaveUp = new Promise<Awaited<typeof proc.exited>>((r) => (giveUp = r));
    const forceStop = async () => {
      if ((await proc.stop(10_000)) === 'timeout') {
        try {
          process.kill(proc.pid, 'SIGKILL');
        } catch {
          // 이미 끝났다.
        }
      }
      setTimeout(() => giveUp({ code: null, signal: 'SIGKILL', stderrTail: '' }), 5_000).unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void forceStop();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      void forceStop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const exit = await Promise.race([proc.exited, gaveUp]).finally(() => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void ask?.close();
    });

    if (aborted) throw new AbortedError();
    // 일을 한 뒤의 실패는 noReset으로 표시한다. 채팅방이 세션을 지우고 처음부터 다시 보내면 같은 수정·명령이 두 번 실행된다.
    const mark = (err: AgentError) => (worked ? Object.assign(err, { noReset: true }) : err);
    if (timedOut) throw mark(new AgentError(`${this.label}: no reply within ${Math.round(opts.timeoutMs / 1000)}s`, true));
    if (failure && !text) throw mark(new AgentError(`${this.label}: ${failure}`, isTransient(failure)));
    if (!text) {
      const why = exit.stderrTail || `exit code ${exit.code ?? exit.signal}`;
      throw mark(new AgentError(`${this.label}: empty reply (${why.slice(-500)})`, true));
    }
    return { text, sessionId: this.sessionId, changes: [...changes], ...(usage ? { usage } : {}) };
  }
}

export interface OpenAIAgentOptions {
  id: AgentId;
  label: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
  instructions?: string;
  fetchImpl?: typeof fetch;
}

/** OpenAI Responses API. 이전 응답 ID로 대화를 잇는다. 파일을 읽지 못하므로 필요한 내용은 프롬프트에 붙여 받는다. */
export class OpenAIAgent implements Agent {
  readonly id: AgentId;
  readonly label: string;
  readonly canReadFiles = false;
  private previousId?: string;

  constructor(private readonly o: OpenAIAgentOptions) {
    this.id = o.id;
    this.label = o.label;
  }

  async send(prompt: string, opts: SendOptions): Promise<AgentReply> {
    const signals = [AbortSignal.timeout(opts.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
    const body: Record<string, unknown> = { model: this.o.model, input: prompt };
    if (this.o.instructions) body.instructions = this.o.instructions;
    if (this.previousId) body.previous_response_id = this.previousId;
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(`${this.o.baseUrl ?? 'https://api.openai.com/v1'}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (opts.signal?.aborted) throw new AbortedError();
      const timeout = (err as Error).name === 'TimeoutError';
      throw new AgentError(`${this.label}: ${timeout ? `no reply within ${Math.round(opts.timeoutMs / 1000)}s` : (err as Error).message}`, true);
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const message = (json.error as { message?: string } | undefined)?.message ?? res.statusText;
      throw new AgentError(`${this.label}: HTTP ${res.status} ${message}`, res.status === 429 || res.status >= 500);
    }
    const text = responseText(json);
    if (!text) throw new AgentError(`${this.label}: empty reply (status ${String(json.status)})`, true);
    if (typeof json.id === 'string') this.previousId = json.id;
    return { text, sessionId: this.previousId, changes: [] };
  }
}

/** Responses API 응답의 output 메시지에서 output_text를 모은다. */
export function responseText(json: Record<string, unknown>): string | undefined {
  if (typeof json.output_text === 'string' && json.output_text.trim()) return json.output_text.trim();
  const out = Array.isArray(json.output) ? json.output : [];
  const parts: string[] = [];
  for (const item of out as { type?: string; content?: { type?: string; text?: string }[] }[]) {
    if (item.type !== 'message') continue;
    for (const c of item.content ?? []) if (c.type === 'output_text' && c.text) parts.push(c.text);
  }
  const text = parts.join('\n').trim();
  return text || undefined;
}
