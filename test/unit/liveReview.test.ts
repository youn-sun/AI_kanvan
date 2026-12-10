import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Agent, SendOptions } from '../../src/orchestra/agents';
import { ChatRoom, type ChatAgentId } from '../../src/orchestra/chat';
import { LiveSession, isLgtm, pickReviewer, reviewPrompt } from '../../src/orchestra/liveReview';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('live review helpers', () => {
  it('picks a reviewer other than the writer', () => {
    expect(pickReviewer('claude')).toBe('codex');
    expect(pickReviewer('codex')).toBe('claude');
    expect(pickReviewer('claude', 'cursor')).toBe('cursor');
    expect(pickReviewer('cursor', 'cursor')).toBe('codex');
  });

  it('recognizes LGTM replies and builds a prompt with the diff', () => {
    expect(isLgtm('LGTM')).toBe(true);
    expect(isLgtm('**LGTM**')).toBe(true);
    expect(isLgtm('문제 없어요')).toBe(true);
    expect(isLgtm('a.ts:3 null 체크가 빠졌어요')).toBe(false);
    const p = reviewPrompt('claude', '로그인 구현', ['a.ts'], '+const x = 1;');
    expect(p).toContain('Claude Code is still writing');
    expect(p).toContain('+const x = 1;');
    expect(p).toContain('LGTM');
    expect(p).not.toContain('already reported');
    expect(reviewPrompt('claude', 'x', ['a.ts'], 'd', ['a.ts:3 null 체크'])).toContain('already reported these earlier');
  });

  it('LiveSession waits for quiet, coalesces changes and reviews the rest on close', async () => {
    vi.useFakeTimers();
    try {
      const runs: string[][] = [];
      const s = new LiveSession(async (files) => void runs.push(files), 20, 0);
      s.touch(['a.ts']);
      s.touch(['b.ts']);
      await vi.advanceTimersByTimeAsync(19);
      expect(runs).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(runs).toEqual([['a.ts', 'b.ts']]);
      s.touch(['c.ts']);
      await s.close(true);
      expect(runs).toHaveLength(2);
      expect(runs[1]).toContain('c.ts');
      // 닫힌 뒤의 변경은 무시한다.
      s.touch(['d.ts']);
      await vi.advanceTimersByTimeAsync(100);
      expect(runs).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reviews ongoing edits within one interval and limits the review frequency', async () => {
    vi.useFakeTimers();
    try {
      const review = vi.fn(async () => undefined);
      const session = new LiveSession(review, 8_000, 30_000, () => Date.now());
      for (let tick = 0; tick < 6; tick++) {
        session.touch(['a.ts']);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(review).toHaveBeenCalledExactlyOnceWith(['a.ts']);
      session.touch(['a.ts']);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(review).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(review).toHaveBeenCalledTimes(2);
      await session.close(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('close(false) drops unreviewed changes', async () => {
    const runs: string[][] = [];
    const s = new LiveSession(async (files) => void runs.push(files), 1000, 0);
    s.touch(['a.ts']);
    await s.close(false);
    expect(runs).toHaveLength(0);
  });
});

/** 작성자는 파일을 고치고 잠시 더 일한다. 리뷰어는 reviewText로 답한다. */
function agents(reviewText: string, inflight: { now: number; max: number }) {
  const calls: Record<ChatAgentId, string[]> = { claude: [], codex: [], cursor: [] };
  const makeAgent = async (id: ChatAgentId, readOnly: boolean): Promise<Agent> => ({
    id: 'coder',
    label: id,
    canReadFiles: true,
    async send(prompt: string, o: SendOptions) {
      calls[id].push(prompt);
      inflight.now += 1;
      inflight.max = Math.max(inflight.max, inflight.now);
      try {
        if (readOnly) return { text: reviewText, changes: [] };
        o.onSession?.(`${id}-s`);
        o.onFiles?.(['src/a.ts']);
        await sleep(60);
        return { text: `${id} 완료`, sessionId: `${id}-s`, changes: ['src/a.ts'] };
      } finally {
        inflight.now -= 1;
      }
    },
  });
  return { calls, makeAgent };
}

async function liveRoom(reviewText: string, leftInOutbox = 0, canDeliver?: (tool: ChatAgentId, sessionId: string) => boolean) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-'));
  const inflight = { now: 0, max: 0 };
  const { calls, makeAgent } = agents(reviewText, inflight);
  const delivered: { tool: ChatAgentId; sessionId: string; text: string }[] = [];
  const r = new ChatRoom({
    cwd: dir,
    file: path.join(dir, 'chat.json'),
    makeAgent,
    onChange: () => undefined,
    liveReview: {
      diff: async (files) => `diff of ${files.join(',')}`,
      deliver: async (tool, sessionId, text) => void delivered.push({ tool, sessionId, text }),
      undeliver: async () => leftInOutbox,
      canDeliver,
      quietMs: 10,
      intervalMs: 0,
    },
  });
  return { r, calls, delivered, inflight };
}

describe('ChatRoom live review delivery check', () => {
  it('marks feedback the writer hook never picked up as missed', async () => {
    const { r } = await liveRoom('src/a.ts:1 버그', 1);
    r.setLiveReview(true);
    r.send('@codex 구현해');
    await r.idle();
    const review = r.state.messages.find((m) => m.live)!;
    expect(review.from).toBe('claude');
    expect(review.live).toMatchObject({ delivered: false, missed: true });
  });
});

describe('ChatRoom live review for writers that cannot take feedback mid-turn', () => {
  it('marks the review "goes with next request" instead of failed, and puts it in the next request', async () => {
    const { r, calls, delivered } = await liveRoom('src/a.ts:1 null 체크가 빠졌어요', 0, (tool) => tool !== 'claude');
    r.setLiveReview(true);
    r.send('@claude 로그인 구현해');
    await r.idle();
    const review = r.state.messages.find((m) => m.live)!;
    expect(review.live).toMatchObject({ delivered: false, nextTurn: true });
    expect(review.live?.missed).toBeUndefined();
    // Hook 대기열에는 넣지 않는다.
    expect(delivered).toEqual([]);
    // 작성자의 다음 요청에 리뷰가 함께 간다.
    r.send('@claude 이어서 해');
    await r.idle();
    expect(calls.claude.at(-1)).toContain('null 체크가 빠졌어요');
  });
});

describe('ChatRoom live review follow-up', () => {
  it('a follow-up already queued before the review finished still receives the review', async () => {
    const { r, calls } = await liveRoom('src/a.ts:1 null 체크가 빠졌어요');
    r.setLiveReview(true);
    r.send('@claude 로그인 구현해');
    // 첫 작성이 끝나기 전에 같은 에이전트에게 후속 요청을 넣는다.
    r.send('@claude 이어서 테스트도 써');
    await r.idle();
    expect(calls.claude).toHaveLength(2);
    expect(calls.claude[1]).toContain('null 체크가 빠졌어요');
  });
});

describe('ChatRoom live review', () => {
  it('reviews the diff while the writer works and feeds problems back into its session', async () => {
    const { r, calls, delivered } = await liveRoom('src/a.ts:1 null 체크가 빠졌어요');
    r.setLiveReview(true);
    r.send('@claude 로그인 구현해');
    await r.idle();
    const review = r.state.messages.find((m) => m.live);
    expect(review).toMatchObject({ from: 'codex', status: 'done', live: { of: 'claude', delivered: true } });
    expect(calls.codex[0]).toContain('diff of src/a.ts');
    expect(delivered).toEqual([{ tool: 'claude', sessionId: 'claude-s', text: expect.stringContaining('null 체크') }]);
    // 작성자의 답은 리뷰를 기다리지 않고 끝난다.
    expect(r.state.messages.find((m) => m.from === 'claude')!.status).toBe('done');
  });

  it('does not deliver LGTM, and stays off unless enabled or in read-only mode', async () => {
    const a = await liveRoom('LGTM');
    a.r.setLiveReview(true);
    a.r.send('@claude 구현해');
    await a.r.idle();
    expect(a.r.state.messages.find((m) => m.live)?.live?.delivered).toBe(false);
    expect(a.delivered).toHaveLength(0);

    const off = await liveRoom('버그');
    off.r.send('@claude 구현해');
    await off.r.idle();
    expect(off.r.state.messages.some((m) => m.live)).toBe(false);

    const ro = await liveRoom('버그');
    ro.r.setLiveReview(true);
    ro.r.setAllowEdits(false);
    ro.r.send('@claude 설명해');
    await ro.r.idle();
    expect(ro.r.state.messages.some((m) => m.live)).toBe(false);
  });
});

describe('ChatRoom parallel', () => {
  it('starts all agents at the same time for @all by default', async () => {
    const { r, inflight } = await liveRoom('LGTM');
    r.send('@all 각자 구현');
    await r.idle();
    expect(inflight.max).toBeGreaterThanOrEqual(3);
  });

  it('runs one by one when parallel is off', async () => {
    const { r, inflight } = await liveRoom('LGTM');
    r.setParallel(false);
    r.send('@all 각자 구현');
    await r.idle();
    expect(inflight.max).toBe(1);
  });

  it('agents mentioned one by one run in the written order (implement, then review)', async () => {
    const { r, inflight, calls } = await liveRoom('LGTM');
    r.send('@claude 구현하고 리뷰는 @codex 가 해');
    await r.idle();
    expect(inflight.max).toBe(1);
    // codex는 claude의 답을 보고 리뷰한다.
    expect(calls.codex[0]).toContain('claude 완료');
  });
});
