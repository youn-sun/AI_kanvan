import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent, SendOptions } from '../../src/orchestra/agents';
import { ChatRoom, type ChatAgentId } from '../../src/orchestra/chat';
import { parseInbox, type InboxDirective } from '../../src/orchestra/inbox';
import type { ToolId } from '../../src/core/types';
import { AgentMail, STALE_SENDING_MS } from '../../src/runner/agentMail';
import { forgetTaken, takeOutboxSync } from '../../src/runner/outbox';
import { RunStore } from '../../src/runner/runStore';

let tmp: string;
const boxes: AgentMail[] = [];
const box = () => {
  const b = new AgentMail(tmp);
  boxes.push(b);
  return b;
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-'));
});
afterEach(async () => {
  for (const b of boxes.splice(0)) b.close();
  await new Promise((r) => setTimeout(r, 200));
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('message lines in code blocks', () => {
  it('ignores inbox lines inside a code block', () => {
    const { directives, rest } = parseInbox('@claude inbox TASK-3: 보내\n```\n@codex inbox TASK-1: 예시\n```');
    expect(directives).toEqual([{ agent: 'claude', cardId: 'TASK-3', message: '보내' }]);
    expect(rest).toContain('@codex inbox TASK-1: 예시');
  });
});

describe('agent mail delivery', () => {
  it('delivers a message to the session outbox exactly once, even when two windows try at the same time', async () => {
    const a = box();
    const b = box();
    const id = await a.enqueue({ tool: 'claude', sessionId: 'S1', text: '테스트 고쳐 줘', from: 'user' });
    const pushed: string[] = [];
    const push = async (_t: string, sid: string, text: string) => {
      await new Promise((r) => setTimeout(r, 20));
      pushed.push(`${sid}:${text}`);
    };
    const results = await Promise.all([a.deliver(id, push), b.deliver(id, push)]);
    expect(pushed).toEqual(['S1:테스트 고쳐 줘']);
    expect(results).toContain('delivered');
    expect((await a.get(id))?.status).toBe('delivered');
    expect(await b.deliver(id, push)).toBe('delivered');
    expect(pushed).toHaveLength(1);
  });

  it('puts the message back to pending when writing the outbox fails, so it can be retried', async () => {
    const a = box();
    const id = await a.enqueue({ tool: 'codex', sessionId: 'S2', text: 'x', from: 'user' });
    await expect(a.deliver(id, async () => Promise.reject(new Error('disk full')))).rejects.toThrow('disk full');
    expect(await a.get(id)).toMatchObject({ status: 'pending', error: 'disk full' });
    expect(await a.deliver(id, async () => undefined)).toBe('delivered');
  });

  it('takes over a message left in sending by a window that died, but only after it went stale', async () => {
    const a = box();
    const id = await a.enqueue({ tool: 'claude', sessionId: 'S3', text: 'x', from: 'user' });
    // 맡은 창이 outbox에 쓰는 도중 멈췄다(sending으로 남음).
    let started!: () => void;
    const claimed = new Promise<void>((r) => (started = r));
    void a.deliver(id, () => {
      started();
      return new Promise<void>(() => undefined);
    });
    await claimed;
    expect((await a.get(id))?.status).toBe('sending');
    const pushed: string[] = [];
    const push = async (_t: string, sid: string) => void pushed.push(sid);
    // 아직 오래되지 않았으면 다른 창이 다시 맡지 않는다.
    expect(await box().deliver(id, push)).toBe('sending');
    expect(pushed).toEqual([]);
    // 오래 멈춘 sending은 다시 맡아 전달한다.
    expect(await box().deliver(id, push, () => Date.now() + STALE_SENDING_MS + 1000)).toBe('delivered');
    expect(pushed).toEqual(['S3']);
  });

  it('does not write the same message into the outbox twice when a window takes over after the first one already wrote it', async () => {
    const store = new RunStore(tmp);
    const a = box();
    const id = await a.enqueue({ tool: 'claude', sessionId: 'S4', text: '한 번만', from: 'user' });
    const push = (tool: ToolId, sid: string, text: string, mailId: string) => store.pushOutbox(tool, sid, text, mailId);
    // 첫 창은 outbox에 쓰고 delivered를 남기기 전에 죽었다.
    let started!: () => void;
    const claimed = new Promise<void>((r) => (started = r));
    void a.deliver(id, async (tool, sid, text, mailId) => {
      await push(tool, sid, text, mailId);
      started();
      return new Promise<void>(() => undefined);
    });
    await claimed;
    expect(await box().deliver(id, push, () => Date.now() + STALE_SENDING_MS + 1000)).toBe('delivered');
    expect(takeOutboxSync(store.outboxDir, 'claude', 'S4')).toEqual(['한 번만']);
  });

  it('does not send it again when the hook already took it before the window died', async () => {
    const store = new RunStore(tmp);
    const a = box();
    const id = await a.enqueue({ tool: 'claude', sessionId: 'S5', text: '한 번만', from: 'user' });
    const push = (tool: ToolId, sid: string, text: string, mailId: string) => store.pushOutbox(tool, sid, text, mailId);
    let started!: () => void;
    const claimed = new Promise<void>((r) => (started = r));
    void a.deliver(id, async (tool, sid, text, mailId) => {
      await push(tool, sid, text, mailId);
      started();
      return new Promise<void>(() => undefined);
    });
    await claimed;
    // 세션의 Hook이 먼저 가져갔다.
    expect(takeOutboxSync(store.outboxDir, 'claude', 'S5')).toEqual(['한 번만']);
    // 다시 보내기: 멈춘 행을 찾아 맡지만, 이미 가져간 메시지라 outbox에 다시 쓰지 않는다.
    const later = () => Date.now() + STALE_SENDING_MS + 1000;
    const b = box();
    expect(await b.unfinished(later)).toEqual([id]);
    expect(await b.deliver(id, push, later)).toBe('delivered');
    expect(takeOutboxSync(store.outboxDir, 'claude', 'S5')).toEqual([]);
    expect(await b.unfinished(later)).toEqual([]);
    // 전달이 끝난 메시지의 taken 기록은 지운다.
    await forgetTaken(store.outboxDir, async (x) => (await b.get(x))?.status !== 'delivered');
    expect(await fs.readdir(path.join(store.outboxDir, 'taken'))).toEqual([]);
  });

  it('retries a message whose outbox write failed', async () => {
    const store = new RunStore(tmp);
    const a = box();
    const id = await a.enqueue({ tool: 'codex', sessionId: 'S6', text: '다시', from: 'user' });
    await expect(a.deliver(id, async () => Promise.reject(new Error('disk full')))).rejects.toThrow();
    expect(await a.unfinished()).toEqual([id]);
    expect(await a.deliver(id, (t, s, text, m) => store.pushOutbox(t, s, text, m))).toBe('delivered');
    expect(takeOutboxSync(store.outboxDir, 'codex', 'S6')).toEqual(['다시']);
  });
});

describe('ChatRoom message lines', () => {
  const agent = (id: ChatAgentId, reply: string, calls: string[]): Agent => ({
    id: 'coder',
    label: id,
    canReadFiles: true,
    async send(prompt: string, _o: SendOptions) {
      calls.push(`${id}:${prompt}`);
      return { text: reply, changes: [] };
    },
  });

  it('sends a message-only line without starting any chat agent, and shows its status and role', async () => {
    const calls: string[] = [];
    const sent: InboxDirective[] = [];
    const r = new ChatRoom({
      cwd: tmp,
      file: path.join(tmp, 'room.json'),
      makeAgent: async (id) => agent(id, 'ok', calls),
      onChange: () => undefined,
      mail: async (d) => {
        sent.push(d);
        return { status: 'delivered', role: 'implementer' };
      },
    });
    const msg = r.send('@claude inbox TASK-3: 리뷰 반영해 줘')!;
    await r.idle();
    expect(calls).toEqual([]);
    expect(sent).toEqual([{ agent: 'claude', cardId: 'TASK-3', message: '리뷰 반영해 줘' }]);
    expect(r.state.messages.find((m) => m.id === msg.id)!.mail).toEqual([
      { to: 'claude', card: 'TASK-3', text: '리뷰 반영해 줘', status: 'delivered', role: 'implementer' },
    ]);
  });

  it('gives the chat agent only the rest of a mixed message, so the line does not go both ways', async () => {
    const calls: string[] = [];
    const r = new ChatRoom({
      cwd: tmp,
      file: path.join(tmp, 'room.json'),
      makeAgent: async (id) => agent(id, 'ok', calls),
      onChange: () => undefined,
      mail: async () => ({ status: 'delivered' }),
    });
    r.send('@claude inbox TASK-3: 카드 세션에만 가는 글\n@codex 이건 채팅에서 답해 줘');
    await r.idle();
    expect(calls.map((c) => c.split(':')[0])).toEqual(['codex']);
    expect(calls[0]).toContain('이건 채팅에서 답해 줘');
    expect(calls[0]).not.toContain('카드 세션에만 가는 글');
  });

  it('sends message lines from an agent reply to the card session, drops them from the reply, and does not hand off', async () => {
    const calls: string[] = [];
    const sent: [InboxDirective, string][] = [];
    const r = new ChatRoom({
      cwd: tmp,
      file: path.join(tmp, 'room.json'),
      makeAgent: async (id) => agent(id, id === 'codex' ? '정리했어요\n@claude inbox TASK-2: 이 함수 테스트 추가해 줘' : 'ok', calls),
      onChange: () => undefined,
      mail: async (d, from) => {
        sent.push([d, from]);
        return { status: 'delivered', role: 'reviewer' };
      },
    });
    r.send('@codex @claude 정리해');
    await r.idle();
    // 사용자가 부른 두 에이전트만 답한다. 메시지 줄의 @claude가 넘김으로 한 번 더 부르지 않는다.
    expect(calls.map((c) => c.split(':')[0])).toEqual(['codex', 'claude']);
    expect(sent).toEqual([[{ agent: 'claude', cardId: 'TASK-2', message: '이 함수 테스트 추가해 줘' }, 'codex']]);
    const reply = r.state.messages.find((m) => m.from === 'codex')!;
    expect(reply.text).toBe('정리했어요');
    expect(reply.mail).toEqual([{ to: 'claude', card: 'TASK-2', text: '이 함수 테스트 추가해 줘', status: 'delivered', role: 'reviewer' }]);
    // 다음 에이전트의 프롬프트(앞 답을 본다)에 메시지 줄이 다시 들어가지 않는다.
    expect(calls[1]).not.toContain('이 함수 테스트 추가해 줘');
  });
});
