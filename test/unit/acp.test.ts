import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpAgent, AcpHost, choosePermission, editedFiles, resolveModelId } from '../../src/orchestra/acp';
import { lineActivity } from '../../src/orchestra/activity';
import { AbortedError, type Agent, type AgentReply } from '../../src/orchestra/agents';

const FAKE_ACP = path.resolve('test/fixtures/fake-acp.mjs');
const hosts: AcpHost[] = [];

async function setup(script = FAKE_ACP, env: Record<string, string> = {}, authTimeoutMs?: number) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-'));
  const spawned: string[][] = [];
  const children: ChildProcess[] = [];
  const host = new AcpHost(
    'cursor-agent',
    cwd,
    (_binary, args, dir) => {
      spawned.push(args);
      const child = spawn(process.execPath, [script, ...args], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
      children.push(child);
      return child;
    },
    authTimeoutMs,
  );
  hosts.push(host);
  const fallbackCalls: string[] = [];
  const fallback = (): Agent => ({
    id: 'coder',
    label: 'cursor',
    canReadFiles: true,
    send: async (prompt): Promise<AgentReply> => {
      fallbackCalls.push(prompt);
      return { text: 'from -p', changes: [] };
    },
  });
  const agent = (o: { readOnly?: boolean; sessionId?: string; model?: string } = {}) =>
    new AcpAgent({ id: 'coder', label: 'cursor', host, cwd, readOnly: !!o.readOnly, sessionId: o.sessionId, model: o.model, fallback, cancelGraceMs: 300 });
  return { cwd, host, spawned, children, agent, fallbackCalls };
}

const isRunning = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

afterEach(() => {
  for (const h of hosts.splice(0)) h.dispose();
});

describe('ACP helpers', () => {
  it('picks allow options in write mode and reject options in read-only mode', () => {
    const options = [
      { optionId: 'a', kind: 'allow_always' },
      { optionId: 'y', kind: 'allow_once' },
      { optionId: 'n', kind: 'reject_once' },
    ];
    expect(choosePermission(options, true)).toEqual({ outcome: { outcome: 'selected', optionId: 'y' } });
    expect(choosePermission(options, false)).toEqual({ outcome: { outcome: 'selected', optionId: 'n' } });
    expect(choosePermission([], true)).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('reads edited files from diffs and edit locations, not from reads', () => {
    const cwd = '/repo';
    expect(editedFiles({ content: [{ type: 'diff', path: '/repo/src/a.ts' }] }, cwd)).toEqual(['src/a.ts']);
    expect(editedFiles({ kind: 'edit', locations: [{ path: '/repo/b.ts' }] }, cwd)).toEqual(['b.ts']);
    expect(editedFiles({ kind: 'read', locations: [{ path: '/repo/c.ts' }] }, cwd)).toEqual([]);
    expect(editedFiles({ content: [{ type: 'diff', path: '/elsewhere/x.ts' }] }, cwd)).toEqual([]);
  });

  it('shows progress lines in the chat activity', () => {
    expect(lineActivity('cursor', JSON.stringify({ type: 'agent-board.progress', activity: 'Edit a.ts' }))).toEqual({ activity: 'Edit a.ts', draft: undefined });
  });
});

describe('AcpAgent', () => {
  it('keeps one resident process across turns and sessions, and continues the same session', async () => {
    const { spawned, agent } = await setup();
    const lines: string[] = [];
    const sessions: string[] = [];
    const first = await agent().send('hello', { timeoutMs: 10_000, onLine: (l) => lines.push(l), onSession: (s) => sessions.push(s) });
    expect(first.sessionId).toMatch(/^s-1-/);
    expect(first.text).toContain('Looking. Done.');
    expect(sessions).toEqual([first.sessionId]);
    expect(lines.some((l) => lineActivity('cursor', l).draft?.includes('Looking'))).toBe(true);

    // 다음 턴: 에이전트 객체는 새로 만들어도 같은 프로세스에서 같은 세션을 이어 간다(다시 불러오지 않는다).
    const second = await agent({ sessionId: first.sessionId }).send('again', { timeoutMs: 10_000 });
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.text).not.toContain('replayed history');
    const pid = (t: string) => /pid (\d+)/.exec(t)?.[1];
    expect(pid(second.text)).toBe(pid(first.text));
    // 다른 세션도 같은 프로세스를 쓴다.
    const other = await agent().send('hi', { timeoutMs: 10_000 });
    expect(other.sessionId).not.toBe(first.sessionId);
    expect(pid(other.text)).toBe(pid(first.text));
    expect(spawned).toEqual([['acp']]);
  });

  it('allows edits in write mode, rejects them in read-only mode, and reports changed files', async () => {
    const { agent } = await setup();
    const files: string[][] = [];
    const write = await agent().send('please edit', { timeoutMs: 10_000, onFiles: (f) => files.push(f) });
    expect(write.changes).toEqual(['src/a.ts']);
    expect(files).toEqual([['src/a.ts']]);
    expect(write.text).toContain('Edited.');

    const ro = await agent({ readOnly: true }).send('please edit', { timeoutMs: 10_000 });
    expect(ro.changes).toEqual([]);
    expect(ro.text).toContain('Rejected.');
  });

  it('cancels a running prompt when stopped', async () => {
    const { agent } = await setup();
    const controller = new AbortController();
    const pending = agent().send('slow task', { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
  });

  it('loads a saved session in a new process, and fails for an unknown one so the chat starts over', async () => {
    const { agent } = await setup();
    const resumed = await agent({ sessionId: 'known-1' }).send('continue', { timeoutMs: 10_000 });
    expect(resumed.sessionId).toBe('known-1');
    // 불러올 때 다시 보내는 지난 대화는 이번 답에 섞지 않는다.
    expect(resumed.text).not.toContain('replayed history');
    await expect(agent({ sessionId: 'gone' }).send('continue', { timeoutMs: 10_000 })).rejects.toThrow(/session not found/);
  });

  it('restarts the process after it dies and loads the session again', async () => {
    const { spawned, agent, host } = await setup();
    const first = await agent().send('hello', { timeoutMs: 10_000 });
    // 프로세스가 죽었다(창은 열려 있음).
    host.restart((host as unknown as { conn: Parameters<AcpHost['restart']>[0] }).conn);
    await new Promise((r) => setTimeout(r, 100));
    // 새 프로세스는 이 세션을 모르므로 불러오기에 실패한다 → 채팅이 새 세션으로 다시 보낸다(기존 동작).
    await expect(agent({ sessionId: first.sessionId }).send('again', { timeoutMs: 10_000 })).rejects.toThrow(/session not found/);
    expect(spawned).toHaveLength(2);
    expect(host.unsupported).toBe(false);
  });

  it('does not start the request when the tab closes while the process is still initializing', async () => {
    const { agent, host, fallbackCalls } = await setup(FAKE_ACP, { FAKE_ACP_INIT_DELAY: '400' });
    const pending = agent().send('hello', { timeoutMs: 10_000 });
    setTimeout(() => host.dispose(), 100);
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
    expect(host.unsupported).toBe(false);
    expect(fallbackCalls).toEqual([]);
    // 닫힌 호스트는 다시 띄우지 않는다.
    await expect(agent().send('again', { timeoutMs: 10_000 })).rejects.toBeInstanceOf(AbortedError);
  });

  it('stops the request even if Stop arrives while the session is being opened', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_INIT_DELAY: '300' });
    const controller = new AbortController();
    const pending = agent().send('please edit', { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
  });

  it('ends the turn by restarting the process when the server ignores the cancel', async () => {
    const { agent, spawned } = await setup(FAKE_ACP, { FAKE_ACP_IGNORE_CANCEL: '1' });
    const controller = new AbortController();
    let started = 0;
    // 요청을 보낸 뒤에 중단한다(세션이 열린 직후).
    const pending = agent().send('slow task', {
      timeoutMs: 10_000,
      signal: controller.signal,
      onSession: () =>
        setTimeout(() => {
          started = Date.now();
          controller.abort();
        }, 100),
    });
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
    // 취소에 응답이 없어도 정해진 시간(테스트에서는 300ms) 뒤 끝난다.
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(Date.now() - started).toBeLessThan(5_000);
    // 다음 요청은 새 프로세스에서 처리한다.
    const next = await agent().send('hello', { timeoutMs: 10_000 });
    expect(next.text).toContain('Done.');
    expect(spawned).toHaveLength(2);
  });

  it('stops right away when the server never answers session/new', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_HANG_NEW: '1' });
    const controller = new AbortController();
    const pending = agent().send('hello', { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 400);
    const started = Date.now();
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
    expect(Date.now() - started).toBeLessThan(2_000);
    // 제한 시간도 세션 준비에 걸린다.
    await expect(agent().send('hello', { timeoutMs: 600 })).rejects.toThrow(/timed out/);
  });

  it('settles the turn after the grace period even if the server ignores both cancel and SIGTERM', async () => {
    const { agent, children } = await setup(FAKE_ACP, { FAKE_ACP_IGNORE_CANCEL: '1', FAKE_ACP_IGNORE_TERM: '1' });
    const controller = new AbortController();
    let started = 0;
    const pending = agent().send('slow task', {
      timeoutMs: 10_000,
      signal: controller.signal,
      onSession: () =>
        setTimeout(() => {
          started = Date.now();
          controller.abort();
        }, 100),
    });
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
    expect(Date.now() - started).toBeLessThan(2_000);
    // 채팅은 바로 풀리고, SIGTERM을 무시한 옛 프로세스도 잠시 뒤 SIGKILL로 실제로 끝난다.
    const old = children[0]!;
    const end = Date.now() + 5_000;
    while (isRunning(old) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    expect(isRunning(old)).toBe(false);
    expect(old.signalCode).toBe('SIGKILL');
  });

  it('retries authentication on the next turn when one authenticate never answers', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_AUTH: 'hang-once' }, 300);
    await expect(agent().send('hello', { timeoutMs: 10_000 })).rejects.toThrow(/authenticate timed out/);
    // 멈춘 인증을 계속 기다리지 않고 다음 턴에 다시 인증해 이어 간다.
    const next = await agent().send('again', { timeoutMs: 10_000 });
    expect(next.text).toContain('Done.');
  });

  it('after cancelling, refuses new permission requests and ignores a late success', async () => {
    const { agent } = await setup();
    const asked: string[] = [];
    const controller = new AbortController();
    const pending = agent().send('late finish', {
      timeoutMs: 10_000,
      signal: controller.signal,
      onPermission: async (req) => {
        asked.push(req.title);
        return 'yes';
      },
      onSession: () => setTimeout(() => controller.abort(), 100),
    });
    await expect(pending).rejects.toBeInstanceOf(AbortedError);
    // 시간 초과로 취소한 경우도 늦은 성공을 받아들이지 않는다.
    await expect(agent().send('late finish', { timeoutMs: 1_500, onPermission: async (req) => (asked.push(req.title), 'yes') })).rejects.toThrow(/timed out/);
    expect(asked).toEqual([]);
  });

  it('switches the model in the same session, and back to the CLI default when the model is cleared', async () => {
    const { agent } = await setup();
    const model = (t: string) => /\[model (.+)\]/.exec(t)?.[1];
    const first = await agent().send('hello', { timeoutMs: 10_000 });
    expect(model(first.text)).toBe('grok-4.7[context=256k,fast=true]');
    // 모델 지정: 채팅에서 고른 이름을 설정이 붙은 ACP ID로 바꿔 보낸다.
    const opus = await agent({ sessionId: first.sessionId, model: 'claude-opus-5-5' }).send('again', { timeoutMs: 10_000 });
    expect(model(opus.text)).toBe('claude-opus-5-5[context=300k,effort=medium]');
    // CLI 기본값: 같은 세션의 다음 요청은 세션을 열 때의 모델로 돌아간다.
    const back = await agent({ sessionId: first.sessionId }).send('and again', { timeoutMs: 10_000 });
    expect(model(back.text)).toBe('grok-4.7[context=256k,fast=true]');
  });

  it('keeps each session on its own model when two sessions alternate models in one process', async () => {
    const { agent } = await setup();
    const model = (t: string) => /\[model (.+)\]/.exec(t)?.[1];
    const GROK = 'grok-4.7[context=256k,fast=true]';
    const OPUS = 'claude-opus-5-5[context=300k,effort=medium]';
    const a = await agent().send('hello', { timeoutMs: 10_000 });
    const b = await agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 10_000 });
    expect(model(a.text)).toBe(GROK);
    expect(model(b.text)).toBe(OPUS);
    // B가 Opus로 바꾼 뒤에도 A(기본값)의 다음 요청은 기본 모델로, B는 다시 Opus로 돈다.
    expect(model((await agent({ sessionId: a.sessionId }).send('next', { timeoutMs: 10_000 })).text)).toBe(GROK);
    expect(model((await agent({ sessionId: b.sessionId, model: 'claude-opus-5-5' }).send('next', { timeoutMs: 10_000 })).text)).toBe(OPUS);
    expect(model((await agent({ sessionId: a.sessionId }).send('next', { timeoutMs: 10_000 })).text)).toBe(GROK);

    // 동시에 보내도 서로 다른 모델의 요청은 겹치지 않아, 각자 자기 모델로 끝난다.
    const [a2, b2] = await Promise.all([
      agent({ sessionId: a.sessionId }).send('wait a bit', { timeoutMs: 10_000 }),
      agent({ sessionId: b.sessionId, model: 'claude-opus-5-5' }).send('wait a bit', { timeoutMs: 10_000 }),
    ]);
    expect(model(a2.text)).toBe(GROK);
    expect(model(b2.text)).toBe(OPUS);
  });

  it('frees the model slot when a request waiting for another model is stopped', async () => {
    const { agent } = await setup();
    const first = await agent().send('hello', { timeoutMs: 10_000 });
    const running = agent({ sessionId: first.sessionId }).send('wait a bit', { timeoutMs: 10_000 });
    const controller = new AbortController();
    const waiting = agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(waiting).rejects.toBeInstanceOf(AbortedError);
    await running;
    // 멈춘 요청이 자리를 잡고 있지 않으므로 다음 요청이 바로 돈다.
    const after = await agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 2_000 });
    expect(after.text).toContain('claude-opus-5-5');
  });

  it('holds the model slot until a model switch settles, even when that request is stopped', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_SET_MODEL_DELAY: '400' });
    const model = (t: string) => /\[model (.+)\]/.exec(t)?.[1];
    const first = await agent().send('hello', { timeoutMs: 10_000 });
    // Opus로 바꾸는 중(서버가 400ms 뒤 적용)에 Stop한다.
    const controller = new AbortController();
    // 거부를 바로 받아 둔다(아래에서 다음 요청을 먼저 기다리는 동안 처리되지 않은 거부가 되지 않게).
    const switching = agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 10_000, signal: controller.signal }).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 150);
    await new Promise((r) => setTimeout(r, 200));
    // 그사이 들어온 기본값 요청은 Opus 변경 결과가 나온 뒤 기본 모델로 되돌리고 돈다(늦은 Opus 적용에 휩쓸리지 않는다).
    const next = await agent({ sessionId: first.sessionId }).send('next', { timeoutMs: 10_000 });
    expect(await switching).toBeInstanceOf(AbortedError);
    expect(model(next.text)).toBe('grok-4.7[context=256k,fast=true]');
  });

  it('does not send the prompt when the deadline passed while waiting for the model switch', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_SET_MODEL_DELAY: '600' });
    const first = await agent().send('hello', { timeoutMs: 10_000 });
    const lines: string[] = [];
    // 세션은 이미 열려 있고, 모델 변경 응답(600ms)이 제한 시간(300ms)보다 늦다.
    const err = await agent({ sessionId: first.sessionId, model: 'claude-opus-5-5' })
      .send('please edit', { timeoutMs: 300, onLine: (l) => lines.push(l) })
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/timed out before the prompt was sent/);
    expect((err as { noReset?: boolean }).noReset).toBe(true);
    expect(lines).toEqual([]);
  });

  it('puts a session loaded first after a restart through the model queue', async () => {
    const { agent } = await setup();
    const model = (t: string) => /\[model (.+)\]/.exec(t)?.[1];
    // 새 프로세스에서 기존 세션부터 이어 연다(기본값). 일하는 사이 다른 세션이 Opus를 요청한다.
    const [loaded, other] = await Promise.all([
      agent({ sessionId: 'known-7' }).send('wait a bit', { timeoutMs: 10_000 }),
      (async () => {
        await new Promise((r) => setTimeout(r, 50));
        return agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 10_000 });
      })(),
    ]);
    expect(model(loaded.text)).toBe('grok-4.7[context=256k,fast=true]');
    expect(model(other.text)).toBe('claude-opus-5-5[context=300k,effort=medium]');
  });

  it('runs a -p style model name (grok-4.7-high) on the matching ACP model, and explains unknown names', async () => {
    const { agent } = await setup();
    const model = (t: string) => /\[model (.+)\]/.exec(t)?.[1];
    // 기본 모델이 아닌 Opus로 먼저 바꿔 둔 뒤, -p 이름으로 Grok을 고르면 실제로 Grok으로 돈다.
    await agent({ model: 'claude-opus-5-5' }).send('hello', { timeoutMs: 10_000 });
    const grok = await agent({ model: 'grok-4.7-high' }).send('hello', { timeoutMs: 10_000 });
    expect(model(grok.text)).toBe('grok-4.7[context=256k,fast=true]');
    // 목록에 없는 이름은 서버에 보내지 않고, 쓸 수 있는 이름을 알려 주며 끝난다.
    const err = await agent({ model: 'gpt-9-ultra' }).send('hello', { timeoutMs: 10_000 }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/no model matching "gpt-9-ultra".*grok-4\.7.*claude-opus-5-5/);
    expect((err as { noReset?: boolean }).noReset).toBe(true);
  });

  it('fails before sending the prompt when the server refuses the model switch', async () => {
    const { agent } = await setup(FAKE_ACP, { FAKE_ACP_REJECT_MODEL: 'claude' });
    const lines: string[] = [];
    const err = await agent({ model: 'claude-opus-5-5' }).send('please edit', { timeoutMs: 10_000, onLine: (l) => lines.push(l) }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/could not switch to model claude-opus-5-5/);
    // 같은 요청을 새 세션으로 다시 보내지 않게 표시하고, 프롬프트는 보내지 않았다(진행 표시가 없다).
    expect((err as { noReset?: boolean }).noReset).toBe(true);
    expect(lines).toEqual([]);
    // 다른 요청은 계속 쓸 수 있다.
    expect((await agent().send('hello', { timeoutMs: 10_000 })).text).toContain('Done.');
  });

  it('maps a chosen model name to the ACP model ID with settings', () => {
    const models = [
      { id: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]', name: 'grok-4.7' },
      { id: 'claude-opus-5-5[context=300k,effort=medium,fast=false]', name: 'claude-opus-5-5' },
      { id: 'auto-smart[optimize_for=balanced]', name: 'Auto Balance' },
    ];
    expect(resolveModelId('claude-opus-5-5', models)).toBe('claude-opus-5-5[context=300k,effort=medium,fast=false]');
    expect(resolveModelId('grok-4.7[context=256k,reasoning_effort=high,fast=true]', models)).toBe(models[0]!.id);
    expect(resolveModelId('auto balance', models)).toBe('auto-smart[optimize_for=balanced]');
    expect(resolveModelId('unknown-model', models)).toBe('unknown-model');
    // -p 방식 이름(`cursor-agent --list-models`)은 뒤의 추론 수준·옵션을 떼고 기본 이름으로 맞춘다.
    expect(resolveModelId('grok-4.7-high', models)).toBe(models[0]!.id);
    expect(resolveModelId('grok-4.7-low-fast', models)).toBe(models[0]!.id);
    expect(resolveModelId('claude-opus-5-5-thinking-high', models)).toBe(models[1]!.id);
    // 숫자로 끝나는 기본 이름 자체는 자르지 않는다.
    expect(resolveModelId('grok-4', models)).toBe('grok-4');
  });

  it('marks failures after the prompt was sent so the chat does not run the same work again', async () => {
    const { agent } = await setup();
    const err = await agent().send('crash now', { timeoutMs: 10_000 }).catch((e: unknown) => e);
    expect((err as { noReset?: boolean }).noReset).toBe(true);
    // 세션을 불러오다 실패한 경우(요청 전)는 표시하지 않는다 → 채팅이 새 세션으로 다시 보낼 수 있다.
    const loadErr = await agent({ sessionId: 'gone' }).send('continue', { timeoutMs: 10_000 }).catch((e: unknown) => e);
    expect((loadErr as { noReset?: boolean }).noReset).toBeUndefined();
  });

  it('asks the chat for permission in write mode and passes the chosen option back', async () => {
    const { agent } = await setup();
    const asked: { title: string; options: { id: string; kind: string }[] }[] = [];
    const rejected = await agent().send('please edit', {
      timeoutMs: 10_000,
      onPermission: async (req) => {
        asked.push(req);
        return req.options.find((o) => o.kind === 'reject_once')?.id;
      },
    });
    expect(asked[0]).toMatchObject({ title: 'Edit src/a.ts', options: [{ id: 'yes', kind: 'allow_once' }, { id: 'no', kind: 'reject_once' }] });
    expect(rejected.text).toContain('Rejected.');
    expect(rejected.changes).toEqual([]);
    const allowed = await agent().send('please edit', { timeoutMs: 10_000, onPermission: async () => 'yes' });
    expect(allowed.changes).toEqual(['src/a.ts']);
    // 읽기 전용은 묻지 않고 거절한다.
    const ro = await agent({ readOnly: true }).send('please edit', { timeoutMs: 10_000, onPermission: async () => 'yes' });
    expect(ro.text).toContain('Rejected.');
  });

  it('authenticates once with the advertised method when the agent asks, and explains how to log in when that fails', async () => {
    const ok = await setup(FAKE_ACP, { FAKE_ACP_AUTH: 'required' });
    const reply = await ok.agent().send('hello', { timeoutMs: 10_000 });
    expect(reply.sessionId).toMatch(/^s-1-/);
    expect(ok.fallbackCalls).toEqual([]);

    // 채팅과 실시간 리뷰가 동시에 세션을 열어도 인증은 한 번만 보낸다(서버는 두 번째 인증을 거절한다).
    const both = await setup(FAKE_ACP, { FAKE_ACP_AUTH: 'required' });
    const [a, b] = await Promise.all([both.agent().send('one', { timeoutMs: 10_000 }), both.agent({ readOnly: true }).send('two', { timeoutMs: 10_000 })]);
    expect(a.sessionId).not.toBe(b.sessionId);

    // 로그인돼 있지 않으면: ACP를 버리지 않고(설정을 존중) 로그인 방법을 알려 준다.
    const denied = await setup(FAKE_ACP, { FAKE_ACP_AUTH: 'deny' });
    await expect(denied.agent().send('hello', { timeoutMs: 10_000 })).rejects.toThrow(/cursor-agent login/);
    expect(denied.host.unsupported).toBe(false);
  });

  it('falls back to the per-turn CLI when the CLI has no ACP mode', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noacp-'));
    const script = path.join(dir, 'no-acp.mjs');
    await fs.writeFile(script, "console.error('unknown command: acp'); process.exit(1);\n");
    const { agent, host, fallbackCalls, spawned } = await setup(script);
    const reply = await agent().send('hello', { timeoutMs: 10_000 });
    expect(reply.text).toBe('from -p');
    // 한 번의 실패는 일시적일 수 있어 다음 턴에 다시 시도한다.
    expect(host.unsupported).toBe(false);
    await agent().send('again', { timeoutMs: 10_000 });
    expect(host.unsupported).toBe(true);
    // 연달아 실패했으니 그다음 턴은 프로세스를 다시 띄우지 않고 바로 headless로 보낸다.
    await agent().send('third', { timeoutMs: 10_000 });
    expect(fallbackCalls).toEqual(['hello', 'again', 'third']);
    expect(spawned).toHaveLength(2);
  });

  it('retries ACP on the next turn when only the first start failed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flaky-'));
    const marker = path.join(dir, 'started-once');
    const script = path.join(dir, 'flaky-acp.mjs');
    // 첫 실행은 바로 죽고, 두 번째부터는 정상 ACP 서버로 동작한다.
    await fs.writeFile(
      script,
      `import { existsSync, writeFileSync } from 'node:fs';\nif (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, '1'); process.exit(1); }\nawait import(${JSON.stringify(FAKE_ACP)});\n`,
    );
    const { agent, host, fallbackCalls } = await setup(script);
    expect((await agent().send('hello', { timeoutMs: 10_000 })).text).toBe('from -p');
    const second = await agent().send('again', { timeoutMs: 10_000 });
    expect(second.text).toContain('Done.');
    expect(fallbackCalls).toEqual(['hello']);
    expect(host.unsupported).toBe(false);
  });
});
