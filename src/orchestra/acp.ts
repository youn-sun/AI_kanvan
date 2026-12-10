// 상주 ACP(Agent Client Protocol) 에이전트. 매 턴 CLI를 새로 띄우는 대신 `<binary> acp` 프로세스 하나를 띄워 두고
// JSON-RPC 2.0(줄 단위 JSON, stdio)으로 세션을 만들고 요청을 보낸다. 지금은 Cursor CLI(`cursor-agent acp`)에 쓴다.
//
// 흐름: initialize → session/new(또는 session/load로 이어 가기) → session/prompt
//   진행 중에는 에이전트가 session/update 알림(글 조각·도구 호출)을 보내고, 권한이 필요하면 session/request_permission을 묻는다.
//   중단은 session/cancel 알림. 응답의 stopReason이 'cancelled'면 중단된 것이다.
// ACP를 지원하지 않는 CLI면(시작·초기화 실패) 호스트가 그 사실을 기억하고, 에이전트는 기존 headless 방식으로 대신 보낸다.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { envWithBinary } from '../runner/tools';
import { AbortedError, AgentError, filesOutside, type Agent, type AgentId, type AgentReply, type SendOptions } from './agents';

export const ACP_PROTOCOL_VERSION = 1;
/** 초기화 응답을 기다리는 시간. 이 안에 답이 없으면 ACP를 지원하지 않는 것으로 본다 */
const INIT_TIMEOUT_MS = 20_000;
/** session/cancel 뒤 응답을 기다리는 시간. 지나면 응답하지 않는 것으로 보고 프로세스를 끝낸다 */
const CANCEL_GRACE_MS = 10_000;
/** 한 번도 시작하지 못한 채 이만큼 연달아 실패하면 ACP를 지원하지 않는 CLI로 보고 더 시도하지 않는다 */
const UNSUPPORTED_AFTER = 2;
/** 모델 변경 응답을 기다리는 시간. 지나면 결과를 알 수 없으므로 프로세스를 다시 띄운다 */
const MODEL_SWITCH_TIMEOUT_MS = 30_000;
/** 모델을 고르지 않았고 기본 모델도 모를 때 쓰는 대기열 키 */
const DEFAULT_MODEL_KEY = '(default)';
/** SIGTERM 뒤 SIGKILL까지 기다리는 시간 */
const KILL_GRACE_MS = 2_000;
/** authenticate 응답을 기다리는 시간. 지나면 이번 인증은 실패로 보고 다음 턴에 다시 시도한다 */
const AUTH_TIMEOUT_MS = 30_000;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

interface Pending {
  resolve: (v: Json) => void;
  reject: (e: Error) => void;
}

/** 에이전트가 클라이언트에게 묻는 요청(권한 등)에 답한다. undefined면 지원하지 않는 메서드다. */
export type AcpRequestHandler = (method: string, params: Json) => Promise<Json | undefined>;

/** JSON-RPC 2.0 연결 하나. 프로세스가 끝나면 남은 요청을 모두 실패시킨다. */
export class AcpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(method: string, params: Json) => void>();
  private stderr = '';
  /** 이 연결로 더는 요청하지 않는다(정리됨). 프로세스가 실제로 끝났는지는 processGone으로 따로 본다 */
  exited = false;
  /** 프로세스가 실제로 끝났다(exit/error 이벤트) */
  private processGone = false;
  /** 끝내는 중(SIGTERM을 보냄) */
  private killing = false;

  /** 프로세스가 실제로 끝났는지(테스트·진단용) */
  get alive(): boolean {
    return !this.processGone;
  }

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onRequest: AcpRequestHandler,
    private readonly protocol: 'ACP' | 'Codex app-server' = 'ACP',
  ) {
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.receive(line));
    child.stderr.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-4000);
    });
    child.on('exit', (code) => {
      this.processGone = true;
      this.fail(new AgentError(`${this.protocol} process exited (${code ?? 'signal'})${this.stderr ? `: ${this.stderr.trim()}` : ''}`, true));
    });
    child.on('error', (err) => {
      this.processGone = true;
      this.fail(new AgentError(`${this.protocol} process failed: ${err.message}`, false));
    });
    // 받는 쪽이 먼저 닫혀도(프로세스 종료) 쓰기 오류로 확장 프로그램이 죽지 않게 한다.
    child.stdin.on('error', () => undefined);
  }

  /** 알림(session/update 등)을 받는다. 해제 함수를 돌려준다. */
  listen(fn: (method: string, params: Json) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
    if (this.exited) return Promise.reject(new AgentError(`${this.protocol} process is not running`, true));
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentError(`${this.protocol} ${method} timed out`, true));
      }, timeoutMs) : undefined;
      this.pending.set(id, {
        resolve: (v) => {
          if (timer) clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          if (timer) clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    if (!this.exited) this.write({ method, params });
  }

  /** SIGTERM으로 끝내고, 무시하면 잠시 뒤 SIGKILL로 끝낸다. 이후 이 연결로는 요청을 보내지 않는다 */
  kill(): void {
    // 요청 정리(exited)와 프로세스 종료(processGone)는 따로 본다. 정리된 연결이라도 프로세스가 살아 있으면 끝낸다.
    if (this.processGone || this.killing) return;
    this.killing = true;
    this.child.kill('SIGTERM');
    const force = setTimeout(() => {
      if (!this.processGone) this.child.kill('SIGKILL');
    }, KILL_GRACE_MS);
    force.unref();
    // 끝나기를 기다리지 않고 남은 요청을 바로 실패시킨다(응답하지 않는 프로세스를 기다리는 일이 없게).
    this.fail(new AgentError(`${this.protocol} process was stopped`, true));
  }

  private write(msg: Json): void {
    const frame = this.protocol === 'ACP' ? { jsonrpc: '2.0', ...msg } : msg;
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private receive(line: string): void {
    let msg: Json;
    try {
      msg = obj(JSON.parse(line));
    } catch {
      return; // 프로토콜 밖의 출력(로그)은 무시한다.
    }
    const id = msg.id;
    if (typeof msg.method === 'string') {
      const params = obj(msg.params);
      if (id === undefined || id === null) {
        for (const fn of this.listeners) fn(msg.method, params);
        return;
      }
      // 에이전트 → 클라이언트 요청
      void this.onRequest(msg.method, params).then(
        (result) =>
          this.write(result === undefined
            ? { id, error: { code: -32601, message: `Method not found: ${msg.method}` } }
            : { id, result }),
        (err: Error) => this.write({ id, error: { code: -32603, message: err.message } }),
      );
      return;
    }
    if (typeof id !== 'number') return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (msg.error) {
      const e = obj(msg.error);
      p.reject(new AgentError(`${this.protocol} error ${String(e.code ?? '')}: ${str(e.message) ?? 'unknown'}`, false));
    } else {
      p.resolve(obj(msg.result));
    }
  }

  private fail(err: Error): void {
    this.exited = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

export interface AcpSessionInfo {
  /** 에이전트가 알려 준 모드 ID 목록 */
  modes: string[];
  mode?: string;
  /** 에이전트가 알려 준 모델 목록(ID에 설정이 붙어 있을 수 있다) */
  models?: { id: string; name: string }[];
}

/**
 * 채팅에서 고른 모델 이름을 ACP 모델 ID로 바꾼다. 정확히 같은 ID → 설정을 뗀 이름이 같은 ID → 표시 이름이 같은 것 순.
 * 목록에 없으면 받은 그대로 보낸다(서버가 거절하면 기본 모델로 진행한다).
 */
/** "grok-4.7[context=256k,reasoning_effort=high]"의 effort·reasoning_effort 값을 바꾼다. 그 값이 없는 모델은 그대로 둔다 */
export function withEffort(modelId: string, effort: string): string {
  return modelId.replace(/([[,])(effort|reasoning_effort)=[^,\]]*/g, `$1$2=${effort}`);
}

export function resolveModelId(want: string, models: { id: string; name: string }[]): string {
  const base = (id: string) => id.replace(/\[.*\]$/, '').toLowerCase();
  const w = want.toLowerCase();
  const exact =
    models.find((m) => m.id === want)?.id ??
    models.find((m) => base(m.id) === base(want))?.id ??
    models.find((m) => m.name.toLowerCase() === w)?.id;
  if (exact) return exact;
  // `cursor-agent --list-models`(-p 방식)의 이름은 기본 이름 뒤에 추론 수준·옵션이 붙는다
  // (예: "grok-4.7-high", "grok-4.7-low-fast", "claude-opus-5-5-thinking-high"). ACP 목록은 기본 이름마다 하나이므로
  // 뒤의 옵션을 하나씩 떼며 기본 이름이 같은 모델을 찾는다.
  const parts = base(want).split('-');
  while (parts.length > 1 && MODEL_SUFFIXES.has(parts.at(-1)!)) {
    parts.pop();
    const stem = parts.join('-');
    const hit = models.find((m) => base(m.id) === stem || m.name.toLowerCase() === stem);
    if (hit) return hit.id;
  }
  return want;
}

/** -p 방식 모델 이름 끝에 붙는 추론 수준·옵션 */
const MODEL_SUFFIXES = new Set(['low', 'medium', 'med', 'high', 'xhigh', 'max', 'min', 'minimal', 'fast', 'thinking', 'reasoning', '1m']);

/** 요청을 중단 신호와 마감 시각에 묶는다. 서버가 응답하지 않아도 Stop·시간 초과 때 바로 끝난다 */
export function guardRequest<T>(p: Promise<T>, signal: AbortSignal | undefined, deadline: number): Promise<T> {
  if (signal?.aborted) return Promise.reject(new AbortedError());
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => done(() => reject(new AgentError('ACP request timed out', true))), Math.max(0, deadline - Date.now()));
    const onAbort = () => done(() => reject(new AbortedError()));
    signal?.addEventListener('abort', onAbort, { once: true });
    let settled = false;
    function done(fn: () => void) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    }
    p.then(
      (v) => done(() => resolve(v)),
      (e: unknown) => done(() => reject(e)),
    );
  });
}

/** 세션별 권한 정책. 쓰기 모드면 허용, 읽기 전용이면 거절한다. */
export function choosePermission(options: unknown, allow: boolean): Json {
  const list = (Array.isArray(options) ? options : []).map(obj);
  const wanted = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  const pick = wanted.map((kind) => list.find((o) => o.kind === kind)).find(Boolean);
  return pick && str(pick.optionId) ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
}

/**
 * 작업 폴더 하나에 상주하는 ACP 프로세스. 여러 세션(읽기·쓰기, 여러 턴)이 한 프로세스를 함께 쓴다.
 * 프로세스가 죽으면 다음 요청 때 다시 띄운다. 처음 띄울 때 실패하면 unsupported가 되어 다시 시도하지 않는다.
 */
export class AcpHost {
  private conn?: AcpConnection;
  private starting?: Promise<{ conn: AcpConnection; caps: Json }>;
  private caps: Json = {};
  /** ACP를 지원하지 않는 CLI. 이후에는 headless 방식으로 보낸다 */
  unsupported = false;
  /** 세션 ID → 지금 진행 중인 턴의 권한 요청 처리. 없으면(턴 밖의 요청) 거절한다 */
  private readonly permissions = new Map<string, (params: Json) => Promise<Json>>();
  /** 창이 닫혀 정리됨. 이후로는 프로세스를 띄우지 않는다 */
  private disposed = false;
  /** 지금 프로세스에서 연(만들었거나 불러온) 세션과 그 모드·모델. 프로세스를 새로 띄우면 비운다 */
  readonly open = new Map<string, AcpSessionInfo>();

  constructor(
    private readonly binary: string,
    private readonly cwd: string,
    private readonly spawnFn: (binary: string, args: string[], cwd: string) => ChildProcessWithoutNullStreams = defaultSpawn,
    /** authenticate 응답을 기다리는 시간(테스트용으로 줄일 수 있다) */
    private readonly authTimeoutMs = AUTH_TIMEOUT_MS,
  ) {}

  async connection(): Promise<{ conn: AcpConnection; caps: Json }> {
    if (this.disposed) throw new AbortedError();
    if (this.conn && !this.conn.exited) return { conn: this.conn, caps: this.caps };
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** initialize 응답의 인증 방법 ID */
  private authMethods: string[] = [];
  private authenticated = false;

  /**
   * 세션 요청을 보내고, 에이전트가 인증을 요구하면(auth_required) 알려 준 방법으로 한 번 인증한 뒤 다시 보낸다.
   * CLI에 이미 로그인돼 있으면 인증은 저장된 자격 증명으로 끝난다. 그래도 안 되면 로그인 안내와 함께 실패한다.
   */
  async withAuth(conn: AcpConnection, method: string, params: Json): Promise<Json> {
    try {
      return await conn.request(method, params);
    } catch (err) {
      if (!isAuthRequired(err) || !this.authMethods.length) throw authHint(err);
      // 같은 연결에서 동시에 세션을 여는 요청(채팅·실시간 리뷰)이 인증을 겹쳐 보내지 않게 하나로 합친다.
      // 이미 다른 요청이 인증을 끝냈으면 다시 인증하지 않고 바로 다시 보낸다.
      if (!this.authenticated) {
        // 인증에도 제한 시간을 둔다. 응답이 없으면 실패로 끝나고 authing이 비워져 다음 턴에 다시 인증한다.
        this.authing ??= conn.request('authenticate', { methodId: this.authMethods[0] }, this.authTimeoutMs).then(
          () => {
            this.authenticated = true;
          },
          (e: Error) => {
            throw authHint(e);
          },
        ).finally(() => {
          this.authing = undefined;
        });
        await this.authing;
      }
      return conn.request(method, params).catch((e: Error) => {
        throw authHint(e);
      });
    }
  }

  /** 진행 중인 인증. 겹친 요청은 이것을 함께 기다린다 */
  private authing?: Promise<void>;

  // ---- 모델: 프로세스 전체에 하나 ----

  /** 이 프로세스의 지금 모델(마지막으로 바꾼 모델, 또는 새 세션이 알려 준 모델) */
  currentModel?: string;
  /** CLI 기본값: 이 프로세스에서 처음 만든 세션이 알려 준 모델 */
  defaultModel?: string;
  /** 지금 모델을 쓰고 있는 요청 수와 그 모델 */
  private modelHolders = 0;
  private holderModel?: string;
  /** 다른 모델의 요청이 끝나기를 기다리는 요청. 자리를 얻으면 true */
  private modelWaiters: (() => boolean)[] = [];

  /** 새 세션이 알려 준 모델을 기록한다(지금 프로세스의 연결일 때만) */
  noteSessionModel(conn: AcpConnection, model: string | undefined): void {
    if (!model || conn !== this.conn) return;
    this.defaultModel ??= model;
    this.currentModel ??= model;
  }

  /** 모델을 바꾼 결과를 기록한다(지금 프로세스의 연결일 때만) */
  setCurrentModel(conn: AcpConnection, model: string): void {
    if (conn === this.conn) this.currentModel = model;
  }

  /**
   * 모델 자리를 얻는다. 같은 모델의 요청끼리는 함께 돌고, 다른 모델의 요청은 앞 요청들이 끝날 때까지 기다린다.
   * 중단·마감 시각이 지나면 기다리던 자리를 정리하고 실패한다. 돌려준 함수로 자리를 내놓는다(여러 번 불러도 한 번만).
   */
  acquireModel(model: string | undefined, signal: AbortSignal | undefined, deadline: number): Promise<() => void> {
    if (!model) return Promise.resolve(() => undefined);
    if (signal?.aborted) return Promise.reject(new AbortedError());
    return new Promise((resolve, reject) => {
      // take()가 타이머를 만들기 전에 바로 불릴 수 있어 담는 그릇을 먼저 둔다.
      const wait: { timer?: NodeJS.Timeout } = {};
      const cleanup = () => {
        if (wait.timer) clearTimeout(wait.timer);
        signal?.removeEventListener('abort', onAbort);
        this.modelWaiters = this.modelWaiters.filter((w) => w !== take);
      };
      const take = (): boolean => {
        if (this.modelHolders > 0 && this.holderModel !== model) return false;
        this.modelHolders += 1;
        this.holderModel = model;
        cleanup();
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.modelHolders -= 1;
          if (this.modelHolders === 0) {
            this.holderModel = undefined;
            // 기다리던 요청에게 차례를 준다. 첫 요청의 모델과 같은 요청은 함께 들어간다.
            for (const w of [...this.modelWaiters]) w();
          }
        });
        return true;
      };
      const onAbort = () => {
        cleanup();
        reject(new AbortedError());
      };
      if (take()) return;
      this.modelWaiters.push(take);
      signal?.addEventListener('abort', onAbort, { once: true });
      wait.timer = setTimeout(() => {
        cleanup();
        reject(new AgentError('ACP model is busy with another request', true));
      }, Math.max(0, deadline - Date.now()));
    });
  }

  /** 세션의 권한 요청을 처리할 함수를 정한다. 해제 함수를 돌려준다 */
  onPermission(sessionId: string, fn: (params: Json) => Promise<Json>): () => void {
    this.permissions.set(sessionId, fn);
    return () => {
      if (this.permissions.get(sessionId) === fn) this.permissions.delete(sessionId);
    };
  }

  /** 응답하지 않는 프로세스를 끝낸다. 남은 요청은 모두 실패하고, 다음 요청 때 새로 띄운다 */
  restart(conn: AcpConnection): void {
    conn.kill();
    if (this.conn === conn) this.conn = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.conn?.kill();
    this.conn = undefined;
    // 초기화 중인 프로세스도 바로 끝낸다(응답을 기다리던 요청은 중단으로 끝난다).
    this.launching?.kill();
  }

  /** 한 번이라도 초기화에 성공했는지. 그 뒤의 시작 실패는 ACP 미지원이 아니라 일시적 실패로 본다 */
  private everConnected = false;
  /** 한 번도 시작하지 못한 채 연달아 실패한 수 */
  private initFailures = 0;

  /** 아직 한 번도 시작하지 못했는지. 그동안의 시작 실패는 그 턴만 headless로 보낸다 */
  get neverConnected(): boolean {
    return !this.everConnected;
  }
  /** 띄웠지만 아직 초기화가 끝나지 않은 프로세스 */
  private launching?: AcpConnection;

  private async start(): Promise<{ conn: AcpConnection; caps: Json }> {
    this.open.clear();
    this.authenticated = false;
    this.authing = undefined;
    // 새 프로세스의 모델은 다시 알아낸다(기다리는 요청의 자리는 그대로 둔다: 끝나면 각자 내놓는다).
    this.currentModel = undefined;
    this.defaultModel = undefined;
    const conn = new AcpConnection(this.spawnFn(this.binary, ['acp'], this.cwd), async (method, params) => {
      if (method === 'session/request_permission') {
        // 진행 중인 턴이 없는 세션의 요청은 안전하게 거절한다.
        const handler = this.permissions.get(str(params.sessionId) ?? '');
        return handler ? handler(params) : choosePermission(params.options, false);
      }
      return undefined;
    });
    this.launching = conn;
    try {
      const init = await conn.request(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          // 파일 읽기·쓰기와 터미널은 에이전트가 직접 한다(클라이언트가 대신하지 않는다).
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'agent-board', version: '0.0.1' },
        },
        INIT_TIMEOUT_MS,
      );
      // 초기화를 기다리는 사이 창이 닫혔으면 프로세스를 남기지 않는다.
      if (this.disposed) {
        conn.kill();
        throw new AbortedError();
      }
      this.conn = conn;
      this.everConnected = true;
      this.caps = obj(init.agentCapabilities);
      this.authMethods = (Array.isArray(init.authMethods) ? init.authMethods : []).map((m) => str(obj(m).id)).filter((m): m is string => !!m);
      return { conn, caps: this.caps };
    } catch (err) {
      conn.kill();
      if (this.disposed) throw new AbortedError();
      // 한 번도 시작하지 못한 채 연달아 실패하면 이 CLI는 ACP를 지원하지 않는 것으로 본다.
      // 한 번의 실패는 일시적일 수 있어 다음 턴에 다시 시도한다(그 턴은 headless로 보낸다).
      if (!this.everConnected && ++this.initFailures >= UNSUPPORTED_AFTER) this.unsupported = true;
      throw err;
    } finally {
      if (this.launching === conn) this.launching = undefined;
    }
  }
}

/** ACP의 인증 필요 오류(-32000, auth_required) */
function isAuthRequired(err: unknown): boolean {
  return err instanceof Error && /ACP error -32000\b|auth(entication)?[ _]required/i.test(err.message);
}

function authHint(err: unknown): Error {
  if (!isAuthRequired(err)) return err as Error;
  return new AgentError(`${(err as Error).message} — run \`cursor-agent login\` in a terminal, then try again`, false);
}

function defaultSpawn(binary: string, args: string[], cwd: string): ChildProcessWithoutNullStreams {
  return spawn(binary, args, { cwd, env: envWithBinary(binary, {}), stdio: ['pipe', 'pipe', 'pipe'] });
}

/** 채팅의 진행 표시용 줄. activity.ts의 lineActivity가 읽는다. */
export function progressLine(p: { activity?: string; draft?: string }): string {
  return JSON.stringify({ type: 'agent-board.progress', ...p });
}

export interface AcpAgentOptions {
  id: AgentId;
  label: string;
  host: AcpHost;
  cwd: string;
  readOnly: boolean;
  model?: string;
  /** 생각 깊이(모델 이름의 effort 값으로 넣는다) */
  effort?: string;
  /** 이어 갈 기존 세션 */
  sessionId?: string;
  /** ACP를 쓸 수 없을 때 대신 보낼 에이전트(기존 headless 방식) */
  fallback: () => Agent;
  /** 중단 뒤 응답을 기다리는 시간. 지나면 프로세스를 끝낸다(테스트용으로 줄일 수 있다) */
  cancelGraceMs?: number;
}

/** ACP 세션 하나로 대화를 이어 가는 에이전트. 첫 요청에 세션을 만들거나(이어 갈 세션이 있으면) 불러온다. */
export class AcpAgent implements Agent {
  readonly id: AgentId;
  readonly label: string;
  readonly canReadFiles = true;
  readonly model?: string;
  sessionId?: string;

  constructor(private readonly o: AcpAgentOptions) {
    this.id = o.id;
    this.label = o.label;
    this.model = o.model || undefined;
    this.sessionId = o.sessionId;
  }

  async send(prompt: string, opts: SendOptions): Promise<AgentReply> {
    if (opts.signal?.aborted) throw new AbortedError();
    if (this.o.host.unsupported) return this.o.fallback().send(prompt, opts);
    let conn: AcpConnection;
    let caps: Json;
    try {
      ({ conn, caps } = await this.o.host.connection());
    } catch (err) {
      if (opts.signal?.aborted || err instanceof AbortedError) throw err instanceof AbortedError ? err : new AbortedError();
      // 아직 한 번도 시작하지 못했으면 이번 턴은 headless로 보낸다(일시적 실패면 다음 턴에 ACP를 다시 시도한다).
      if (this.o.host.unsupported || this.o.host.neverConnected) return this.o.fallback().send(prompt, opts);
      throw err;
    }
    // 세션 준비(불러오기·만들기·모드·모델)에도 중단과 제한 시간을 건다. 서버가 응답하지 않아도 Stop하면 바로 끝난다.
    const deadline = Date.now() + opts.timeoutMs;
    const guard = <T>(p: Promise<T>) => guardRequest(p, opts.signal, deadline);
    const realCwd = await guard(fs.realpath(this.o.cwd).catch(() => this.o.cwd));
    const host = this.o.host;
    const { sessionId, info } = await this.openSession(conn, caps, guard);
    // 모델은 프로세스 전체에 적용된다(한 세션에서 바꾸면 같은 프로세스의 다른 세션도 바뀐다).
    // 그래서 원하는 모델이 다른 요청끼리는 동시에 돌지 않게 하고, 요청 직전에 프로세스의 지금 모델과 비교해 바꾼다.
    // 모델을 비우면(CLI 기본값) 이 프로세스가 처음 알려 준 모델로 되돌린다.
    const resolved = this.o.model ? resolveModelId(this.o.model, info.models ?? []) : host.defaultModel;
    // 목록에 없는 이름이면 서버에 보내 봐야 거절된다. 쓸 수 있는 이름을 알려 주며 프롬프트 전에 끝낸다.
    if (this.o.model && info.models?.length && !info.models.some((m) => m.id === resolved)) {
      const names = info.models.map((m) => m.name).join(', ');
      throw Object.assign(new AgentError(`Cursor (ACP) has no model matching "${this.o.model}". Pick one of: ${names}`, false), { noReset: true });
    }
    // 생각 깊이는 모델 이름의 effort·reasoning_effort 값으로 넣는다(Cursor ACP 모델 이름 형식).
    const target = resolved && this.o.effort ? withEffort(resolved, this.o.effort) : resolved;
    // 기본 모델을 아직 모르더라도(모델 목록이 없는 서버) 대기열은 거친다: 다른 모델의 요청과 겹치지 않게.
    const release = await host.acquireModel(target ?? DEFAULT_MODEL_KEY, opts.signal, deadline);
    try {
      // Cursor는 모델 변경이 프로세스 전체에 남는다(새 세션도 마지막으로 바꾼 모델로 시작한다. 2026-12-10 실제 CLI로 확인).
      if (target && target !== host.currentModel) {
        // 모델 변경의 결과(성공·거부)를 확인하기 전에는 자리를 내놓지 않는다. Stop을 눌러도 결과를 기다린다
        // (먼저 내놓으면 다음 요청이 시작된 뒤 늦게 적용된 변경이 그 요청의 모델을 바꾼다).
        try {
          await conn.request('session/set_model', { sessionId, modelId: target }, MODEL_SWITCH_TIMEOUT_MS);
          host.setCurrentModel(conn, target);
        } catch (err) {
          // 결과를 알 수 없으면(시간 초과) 이 프로세스의 모델 상태를 믿을 수 없으므로 다시 띄운다.
          if (/timed out/.test((err as Error).message)) host.restart(conn);
          if (opts.signal?.aborted) throw new AbortedError();
          // 거부되면 다른 모델로 몰래 진행하지 않고 프롬프트를 보내기 전에 오류로 끝낸다(같은 요청을 다시 보내지 않게 표시).
          throw Object.assign(new AgentError(`Cursor could not switch to model ${target}: ${(err as Error).message}`, false), { noReset: true });
        }
      }
      // 이 확인과 session/prompt 전송 사이에는 await가 없다(그사이 Stop이 빠져나가지 않게).
      if (opts.signal?.aborted) throw new AbortedError();
      // 모델 변경 결과를 기다리는 사이 마감 시각이 지났으면 프롬프트를 보내지 않는다.
      if (Date.now() >= deadline) throw Object.assign(new AgentError('ACP request timed out before the prompt was sent', true), { noReset: true });
      opts.onSession?.(sessionId);
      return await this.prompt(conn, sessionId, prompt, opts, realCwd, deadline);
    } finally {
      release();
    }
  }

  /**
   * 세션을 연다. 이 프로세스에서 이미 연 세션은 다시 불러오지 않는다(에이전트 객체는 턴마다 새로 만들어진다).
   * 권한 정책·모드·모델은 턴마다 맞춘다(읽기 전용 전환, 모델 변경이 다음 턴에 바로 적용되게).
   */
  private async openSession(conn: AcpConnection, caps: Json, guard: <T>(p: Promise<T>) => Promise<T>): Promise<{ sessionId: string; info: AcpSessionInfo }> {
    const host = this.o.host;
    let info = this.sessionId ? host.open.get(this.sessionId) : undefined;
    if (!info) {
      const params = { cwd: this.o.cwd, mcpServers: [] };
      let res: Json;
      if (this.sessionId) {
        // 이어 갈 세션을 불러올 수 없으면 실패로 끝낸다. 채팅은 새 세션으로 전체 대화를 다시 보낸다.
        if (!caps.loadSession) throw new AgentError('ACP agent cannot load sessions', false);
        res = await guard(host.withAuth(conn, 'session/load', { ...params, sessionId: this.sessionId }));
      } else {
        res = await guard(host.withAuth(conn, 'session/new', params));
        const id = str(res.sessionId);
        if (!id) throw new AgentError('ACP session/new returned no sessionId', false);
        this.sessionId = id;
      }
      const modes = obj(res.modes);
      const models = obj(res.models);
      info = {
        modes: (Array.isArray(modes.availableModes) ? modes.availableModes : []).map((m) => str(obj(m).id)).filter((m): m is string => !!m),
        mode: str(modes.currentModeId),
        models: (Array.isArray(models.availableModels) ? models.availableModels : []).map(obj).flatMap((m) => {
          const id = str(m.modelId);
          return id ? [{ id, name: str(m.name) ?? id }] : [];
        }),
      };
      host.open.set(this.sessionId, info);
      // 이 프로세스에서 처음 연 세션(새로 만들었든 불러왔든)이 알려 준 모델이 프로세스의 지금 모델이자 CLI 기본값이다.
      // 재시작 뒤 기존 세션부터 이어 열어도 기본 모델을 알게 되어, 모델 대기열과 기본값 되돌리기가 동작한다.
      host.noteSessionModel(conn, str(models.currentModelId));
    }
    const sessionId = this.sessionId!;
    // 읽기 전용이면 질문 모드로 바꾼다(모드가 없으면 권한 거절로만 막는다).
    const want = (this.o.readOnly ? ['ask', 'plan'] : ['agent', 'code', 'default']).find((m) => info.modes.includes(m));
    if (want && want !== info.mode) {
      await guard(conn.request('session/set_mode', { sessionId, modeId: want }).then(() => (info.mode = want), () => undefined));
    }
    return { sessionId, info };
  }

  private async prompt(conn: AcpConnection, sessionId: string, prompt: string, opts: SendOptions, realCwd: string, deadline: number): Promise<AgentReply> {
    const segments: string[] = [];
    let current = '';
    const changes = new Set<string>();
    const titles = new Map<string, string>();
    /** 도구 호출 ID → 종류(read·edit·execute 등). 권한 요청에 종류가 없으면 이것을 쓴다 */
    const kinds = new Map<string, string>();
    /** 취소가 시작됨(Stop 또는 시간 초과). 이후의 권한 요청과 늦은 완료 응답은 받아들이지 않는다 */
    let cancelling = false;
    const flush = () => {
      const text = current.trim();
      current = '';
      if (!text) return;
      segments.push(text);
      opts.onLine?.(progressLine({ draft: text }));
    };
    const off = conn.listen((method, params) => {
      if (method !== 'session/update' || params.sessionId !== sessionId) return;
      const u = obj(params.update);
      switch (u.sessionUpdate) {
        case 'agent_message_chunk': {
          const c = obj(u.content);
          if (c.type === 'text') current += str(c.text) ?? '';
          break;
        }
        case 'tool_call':
        case 'tool_call_update': {
          const id = str(u.toolCallId) ?? '';
          const title = str(u.title) ?? titles.get(id);
          if (title) titles.set(id, title);
          if (str(u.kind)) kinds.set(id, str(u.kind)!);
          if (u.sessionUpdate === 'tool_call') {
            flush();
            if (title) opts.onLine?.(progressLine({ activity: title.slice(0, 120) }));
          }
          // 고친 파일: diff 내용의 경로, 또는 편집 도구의 위치
          if (u.status === 'completed') {
            const files = editedFiles(u, this.o.cwd, realCwd);
            if (files.length) {
              for (const f of files) changes.add(f);
              opts.onFiles?.(files);
            }
          }
          break;
        }
        default:
          break;
      }
    });
    // 권한 요청: 읽기 전용이면 거절, 쓰기 모드면 채팅에서 사람에게 묻는다(물을 곳이 없으면 허용).
    let cancelPermission: (() => void) | undefined;
    const offPermission = this.o.host.onPermission(sessionId, async (params) => {
      // 취소 중에 온 권한 요청은 묻지 않고 취소로 답한다(ACP 규격: 취소 뒤 대기 중인 권한 요청은 cancelled).
      if (cancelling) return { outcome: { outcome: 'cancelled' } };
      if (this.o.readOnly) return choosePermission(params.options, false);
      if (!opts.onPermission) return choosePermission(params.options, true);
      const call = obj(params.toolCall);
      const options = (Array.isArray(params.options) ? params.options : []).map(obj).flatMap((o) => {
        const id = str(o.optionId);
        return id ? [{ id, name: str(o.name) ?? id, kind: str(o.kind) ?? '' }] : [];
      });
      const title = str(call.title) ?? titles.get(str(call.toolCallId) ?? '') ?? 'Tool call';
      const kind = str(call.kind) ?? kinds.get(str(call.toolCallId) ?? '');
      // 파일 요청(read·edit·delete·move)은 대상이 작업 폴더 안일 때만 자동 허용될 수 있다.
      const locs = (Array.isArray(call.locations) ? call.locations : []).map(obj).flatMap((l) => (str(l.path) ? [str(l.path)!] : []));
      const outside = kind && ['read', 'edit', 'delete', 'move'].includes(kind) ? filesOutside(this.o.cwd, locs, realCwd) : false;
      // 명령 원문(에이전트가 rawInput으로 주면). 없으면 Smart 모드가 제목으로만 판단한다.
      const raw = obj(call.rawInput);
      const rawCommand = str(raw.command) ?? (Array.isArray(raw.command) ? (raw.command as unknown[]).join(' ') : undefined);
      const answer = await new Promise<string | undefined>((resolve) => {
        cancelPermission = () => resolve(undefined);
        void opts.onPermission!({ title, options, ...(kind ? { kind } : {}), ...(outside ? { outside } : {}), ...(rawCommand ? { command: rawCommand } : {}) }).then(resolve, () => resolve(undefined));
      });
      cancelPermission = undefined;
      // 사람이 고르는 사이 취소가 시작됐으면 고른 답을 버린다.
      if (cancelling) return { outcome: { outcome: 'cancelled' } };
      return answer && options.some((o) => o.id === answer) ? { outcome: { outcome: 'selected', optionId: answer } } : { outcome: { outcome: 'cancelled' } };
    });
    // 중단·시간 초과: session/cancel을 보내고, 유예 시간 안에 응답이 없으면 프로세스를 끝내고 이 턴을 바로 정리한다.
    // 프로세스가 끝나지 않아도(신호 무시) 기다리지 않으므로, 응답하지 않는 서버 때문에 대기열이 멈추지 않는다.
    let killTimer: NodeJS.Timeout | undefined;
    let giveUp: (() => void) | undefined;
    const abandoned = new Promise<never>((_, reject) => {
      giveUp = () => reject(new AgentError('ACP agent did not respond to cancel', true));
    });
    abandoned.catch(() => undefined);
    let timedOut = false;
    const onAbort = () => {
      if (cancelling) return;
      cancelling = true;
      cancelPermission?.();
      conn.notify('session/cancel', { sessionId });
      killTimer = setTimeout(() => {
        this.o.host.restart(conn);
        giveUp?.();
      }, this.o.cancelGraceMs ?? CANCEL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, Math.max(0, deadline - Date.now()));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await Promise.race([conn.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }), abandoned]);
      flush();
      // 취소를 시작한 뒤의 완료는 늦게 온 성공이라도 받아들이지 않는다(사용자는 이미 멈췄거나 시간이 지났다).
      if (cancelling || res.stopReason === 'cancelled') {
        if (opts.signal?.aborted) throw new AbortedError();
        throw new AgentError('ACP prompt timed out', true);
      }
      return { text: segments.join('\n\n'), sessionId, changes: [...changes] };
    } catch (err) {
      // 연결이 끊기면 다음 요청 때 새 프로세스를 띄우고 세션을 다시 불러온다(start가 open을 비운다).
      if (opts.signal?.aborted) throw new AbortedError();
      // 요청을 보낸 뒤의 실패는 에이전트가 이미 일부를 했을 수 있으므로 채팅이 같은 요청을 다시 보내지 않게 표시한다.
      const e = timedOut ? new AgentError('ACP prompt timed out', true) : (err as Error);
      throw Object.assign(e, { noReset: true });
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      offPermission();
      off();
    }
  }
}

/** 완료된 도구 호출에서 고친 파일(작업 폴더 기준 경로)을 뽑는다. 읽기 도구의 위치는 세지 않는다. */
export function editedFiles(update: Json, cwd: string, realCwd = cwd): string[] {
  const out = new Set<string>();
  // 에이전트는 실제 경로(심볼릭 링크를 푼 경로, 예: macOS의 /private/var)로 알릴 수 있다. 두 기준 중 안쪽으로 나오는 쪽을 쓴다.
  const inside = (base: string, p: string) => {
    const r = path.relative(base, p);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : undefined;
  };
  const rel = (p: string) => (path.isAbsolute(p) ? (inside(cwd, p) ?? inside(realCwd, p) ?? path.relative(cwd, p)) : p).split(path.sep).join('/');
  for (const c of (Array.isArray(update.content) ? update.content : []).map(obj)) {
    if (c.type === 'diff' && str(c.path)) out.add(rel(c.path as string));
  }
  if (update.kind === 'edit' || update.kind === 'delete' || update.kind === 'move') {
    for (const l of (Array.isArray(update.locations) ? update.locations : []).map(obj)) {
      if (str(l.path)) out.add(rel(l.path as string));
    }
  }
  return [...out].filter((p) => p && !p.startsWith('..'));
}
