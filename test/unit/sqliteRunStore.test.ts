import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyEvent, type AgentEvent, type RunRecord } from '../../src/core/runs';
import { RunStore } from '../../src/runner/runStore';
import { SqliteRunStore, openRunStore, sqliteAvailable } from '../../src/runner/sqliteRunStore';

let tmp: string;
const stores: SqliteRunStore[] = [];
const open = () => {
  const s = new SqliteRunStore(tmp);
  stores.push(s);
  return s;
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-runs-'));
});
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const now = () => new Date().toISOString();
const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 60 * 60_000).toISOString();
const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: '1', cardId: 'TASK-1', role: 'implementer', tool: 'claude', status: 'waiting',
  startedAt: now(), inputVersions: {}, lastSeenAt: now(), lastSeq: {}, statusVersionAtStart: 0, ...over,
});
const ev = (eventId: string, type: AgentEvent['type'], seq: number, occurredAt = now(), extra: Partial<AgentEvent> = {}): AgentEvent => ({
  eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt, ...extra,
});
const hook = (eventId: string, seq: number, occurredAt = now()): AgentEvent =>
  ev(eventId, 'turn.started', seq, occurredAt, { cardId: undefined, runId: undefined, source: 'hook', toolSessionId: `S-${eventId}` });

describe('SQLite run store (step 7)', () => {
  it('is available on this Node and is what openRunStore picks', () => {
    expect(sqliteAvailable()).toBe(true);
    expect(openRunStore(tmp)).toBeInstanceOf(SqliteRunStore);
  });

  it('replays events that were appended but not applied before the window closed', async () => {
    const a = open();
    await a.loadRuns();
    await a.saveRuns({ runs: [run()], seenEventIds: [] });
    await a.appendEvent(ev('e1', 'run.started', 0));
    await a.appendEvent(ev('e2', 'run.ended', 1));
    // 저장하지 못하고 꺼졌다. 다음에 열면 반영된다.
    const state = await open().loadRuns();
    expect(state.runs[0]!.status).toBe('ended');
    expect(state.lastEventId).toBe('e2');
    // 다시 열어도 같은 이벤트를 두 번 적용하지 않는다.
    expect((await open().loadRuns()).runs).toHaveLength(1);
  });

  it('hands each window the events other windows appended, before its own', async () => {
    const a = open();
    const b = open();
    await a.loadRuns();
    await b.loadRuns();
    await a.appendEvent(hook('x1', 1));
    await a.appendEvent(hook('x2', 2));
    const res = await b.appendEvent(hook('y1', 3));
    expect(res.foreign.map((e) => e.eventId)).toEqual(['x1', 'x2']);
    expect((await b.appendEvent(hook('y2', 4))).foreign).toEqual([]);
    // 같은 ID는 한 번만 들어간다.
    await a.appendEvent(hook('y2', 4));
    expect((await a.loadEvents()).map((e) => e.eventId)).toEqual(['x1', 'x2', 'y1', 'y2']);
  });

  it('fixes the step 2 known limit: a stale window no longer overwrites a run another window finished', async () => {
    const writer = open();
    await writer.loadRuns();
    await writer.appendEvent(ev('e1', 'run.started', 0, daysAgo(50)));
    await writer.saveRuns({ runs: [run({ status: 'running', lastSeq: { runner: 0 } })], seenEventIds: [], lastEventId: 'e1' });
    // 창 B가 먼저 열어 실행 중으로 기억한다.
    const b = open();
    let stateB = await b.loadRuns();
    expect(stateB.runs[0]!.status).toBe('running');
    // 그사이 오래된 종료 이벤트와 새 이벤트가 쌓이고, 창 A가 반영한 뒤 오래된 종료 이벤트를 정리한다.
    await writer.appendEvent(ev('e2', 'run.ended', 1, daysAgo(40)));
    await writer.appendEvent(hook('e3', 1));
    expect((await open().loadRuns()).runs[0]!.status).toBe('ended');
    // 창 B가 이벤트를 붙이고 자기 상태를 저장한다(runService.dispatch와 같은 순서).
    const e4 = hook('e4', 2);
    const { end, foreign } = await b.appendEvent(e4);
    for (const f of foreign) stateB = applyEvent(stateB, f).state;
    stateB = { ...applyEvent(stateB, e4).state, lastEventOffset: end };
    await b.saveRuns(stateB);
    // B가 바꾸지 않은 회차는 쓰지 않으므로 완료 상태가 남는다.
    expect((await open().loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('does not overwrite a run another window finished, even when the stale window changed that run itself', async () => {
    const a = open();
    const b = open();
    await a.loadRuns();
    await a.saveRuns({ runs: [run({ status: 'running', lastSeq: { runner: 0 } })], seenEventIds: [] });
    let stateB = await b.loadRuns();
    expect(stateB.runs[0]!.status).toBe('running');
    // 창 A가 종료 이벤트를 반영해 저장한다.
    const stateA = await a.loadRuns();
    const end = ev('end', 'run.ended', 1);
    await a.appendEvent(end);
    await a.saveRuns(applyEvent(stateA, end).state);
    // 옛 창 B는 같은 회차를 고친다(조용한 회차를 unknown으로 표시하는 것처럼) — 종료를 모른 채.
    stateB = { ...stateB, runs: stateB.runs.map((r) => ({ ...r, status: 'unknown' as const, statusDetail: 'quiet' })) };
    await b.saveRuns(stateB);
    // 다른 창의 ended가 남는다. 다시 열어도(이벤트를 다시 적용해도) 그대로다.
    expect((await open().peekRuns())[0]!.status).toBe('ended');
    expect((await open().loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('marks events applied only when the saved state includes them', async () => {
    const a = open();
    const state = await a.loadRuns();
    await a.saveRuns({ ...state, runs: [run({ status: 'running', lastSeq: { runner: 0 } })] });
    // 덧붙였지만 반영하지 못한 이벤트(반영 저장이 실패한 경우)
    await a.appendEvent(ev('end', 'run.ended', 1));
    // 그 뒤 반영과 무관한 저장이 성공해도, 그 이벤트를 반영된 것으로 남기지 않는다.
    await a.saveRuns({ ...state, runs: [run({ status: 'running', lastSeq: { runner: 0 }, statusDetail: 'touched' })] });
    expect((await open().loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('keeps nothing from a save whose commit failed, so the next save writes the run again', async () => {
    const a = open();
    const state = await a.loadRuns();
    await a.saveRuns({ ...state, runs: [run({ status: 'running', lastSeq: { runner: 0 } })] });
    const loaded = await a.loadRuns();
    const end = ev('end', 'run.ended', 1);
    await a.appendEvent(end);
    const ended = applyEvent(loaded, end).state;
    // 커밋이 한 번 실패한다(디스크 가득 등). 트랜잭션은 롤백된다.
    const db = (a as unknown as { db: { exec(sql: string): void } }).db;
    const exec = db.exec.bind(db);
    let fail = true;
    db.exec = (sql: string) => {
      if (fail && sql === 'COMMIT') {
        fail = false;
        throw new Error('disk full');
      }
      exec(sql);
    };
    await expect(a.saveRuns(ended)).rejects.toThrow('disk full');
    // 같은 상태로 다시 저장하면 회차가 실제로 쓰인다(기억만 앞서가 건너뛰지 않는다).
    await a.saveRuns(ended);
    expect((await open().peekRuns())[0]!.status).toBe('ended');
  });

  it('counts migrated events as applied only up to the snapshot, replaying any that came in after it', async () => {
    const legacy = new RunStore(tmp);
    await legacy.appendEvent(ev('e1', 'run.started', 0));
    await legacy.saveRuns({ runs: [run({ status: 'running', lastSeq: { runner: 0 } })], seenEventIds: ['e1'], lastEventId: 'e1' });
    // 스냅숏을 읽은 뒤 로그에 종료 이벤트가 한 줄 더 들어온 상황(옮기면서 이벤트를 읽을 때 처음 보인다)
    const late = ev('late-end', 'run.ended', 1);
    const original = RunStore.prototype.loadEvents;
    const spy = vi.spyOn(RunStore.prototype, 'loadEvents').mockImplementation(async function (this: RunStore) {
      return [...(await original.call(this)), late];
    });
    try {
      const state = await open().loadRuns();
      // 그 이벤트는 반영된 것으로 치지 않고, 같은 불러오기가 다시 적용한다.
      expect(state.runs[0]!.status).toBe('ended');
    } finally {
      spy.mockRestore();
    }
  });

  it('lets only the window that won the migration rename the old files', async () => {
    const legacy = new RunStore(tmp);
    await legacy.saveRuns({ runs: [run({ status: 'running' })], seenEventIds: [] });
    await legacy.appendEvent(ev('e1', 'run.started', 0));
    // 두 창이 동시에 처음 연다.
    const [s1, s2] = await Promise.all([open().loadRuns(), open().loadRuns()]);
    expect(s1.runs).toHaveLength(1);
    expect(s2.runs).toHaveLength(1);
    // 백업은 원래 내용을 담고 있다(진 창이 빈 파일로 덮지 않았다).
    const backup = JSON.parse(await fs.readFile(path.join(tmp, 'runs.json.migrated'), 'utf8')) as { runs: unknown[] };
    expect(backup.runs).toHaveLength(1);
    expect((await fs.readFile(path.join(tmp, 'events.jsonl.migrated'), 'utf8')).trim()).not.toBe('');
  });

  it('writes only the runs a window changed, so two windows keep each other’s new runs', async () => {
    const a = open();
    const b = open();
    await a.loadRuns();
    const stateB = await b.loadRuns();
    await a.saveRuns({ runs: [run({ runId: '1' })], seenEventIds: [] });
    // B는 A의 새 회차를 모른 채 자기 회차만 저장한다.
    await b.saveRuns({ ...stateB, runs: [run({ runId: '2', cardId: 'TASK-2' })] });
    expect((await open().peekRuns()).map((r) => r.runId).sort()).toEqual(['1', '2']);
  });

  it('drops events past the retention period but keeps the last one', async () => {
    const a = open();
    await a.loadRuns();
    await a.appendEvent(hook('old1', 1, daysAgo(40)));
    await a.appendEvent(hook('old2', 2, daysAgo(35)));
    await a.saveRuns(await a.loadRuns());
    expect((await open().loadEvents()).map((e) => e.eventId)).toEqual(['old2']);
  });

  it('moves the existing JSON records into the database once and keeps the old files as .migrated', async () => {
    const legacy = new RunStore(tmp);
    await legacy.appendEvent(ev('e1', 'run.started', 0));
    await legacy.saveRuns({ runs: [run({ status: 'running', lastSeq: { runner: 0 } })], seenEventIds: ['e1'], lastEventId: 'e1' });
    await legacy.appendEvent(ev('e2', 'run.ended', 1));
    const state = await open().loadRuns();
    expect(state.runs[0]!.status).toBe('ended');
    expect(await fs.readdir(tmp)).toEqual(expect.arrayContaining(['board.db', 'runs.json.migrated', 'events.jsonl.migrated']));
    // 옮긴 이벤트는 이미 반영된 것이라 다시 적용하지 않는다.
    const again = await open().loadRuns();
    expect(again.runs).toHaveLength(1);
    expect(again.runs[0]!.status).toBe('ended');
  });
});
