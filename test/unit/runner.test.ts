import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { localDate } from '../../src/core/board';
import { applyEvent, type AgentEvent } from '../../src/core/runs';
import { addToExclude, changesSince, codeRef, createWorktree, defaultWorkspace, docHistory, headCommit, isTracked } from '../../src/runner/git';
import { HOOK_MARKER, hookCommand, installHooks, mergeCursorHooks, mergeMatcherHooks } from '../../src/runner/hookInstall';
import { isProcessAlive, spawnAgent } from '../../src/runner/process';
import { parseReport, parseReview } from '../../src/runner/prompt';
import { RunStore } from '../../src/runner/runStore';

let tmp: string;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-runner-')));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function gitInit(dir: string) {
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 't');
  return run;
}

describe('git (W-1, A-3)', () => {
  it('creates a worktree and tracks code versions', async () => {
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(repo);
    const run = gitInit(repo);
    await fs.writeFile(path.join(repo, 'a.txt'), 'a');
    run('add', '.');
    run('commit', '-qm', 'init');

    const ws = defaultWorkspace(repo, 'TASK-1');
    expect(ws).toEqual({ branch: 'task/TASK-1', worktree: '../repo-worktrees/TASK-1' });
    await createWorktree(repo, ws.worktree, ws.branch);
    const wt = path.resolve(repo, ws.worktree);
    const base = await headCommit(wt);
    expect(await codeRef(wt)).toBe(base);

    await fs.writeFile(path.join(wt, 'a.txt'), 'changed');
    const dirty = await codeRef(wt);
    expect(dirty).toMatch(new RegExp(`^${base}\\+[0-9a-f]{16}$`));
    await fs.writeFile(path.join(wt, 'new.txt'), 'n');
    const dirtier = await codeRef(wt);
    expect(dirtier).not.toBe(dirty);

    const changes = await changesSince(wt, base);
    expect(changes.files.sort()).toEqual(['a.txt', 'new.txt']);
    expect(changes.diff).toContain('+changed');

    // Hook 파일은 이 기기에서만 Git 추적에서 빠진다 (S-2). worktree도 같은 exclude를 쓴다.
    await addToExclude(wt, ['/.cursor/hooks.json']);
    await addToExclude(wt, ['/.cursor/hooks.json']);
    expect(await fs.readFile(path.join(repo, '.git/info/exclude'), 'utf8')).toMatch(/^\/\.cursor\/hooks\.json$/m);
    await fs.mkdir(path.join(wt, '.cursor'));
    await fs.writeFile(path.join(wt, '.cursor/hooks.json'), '{}');
    expect((await changesSince(wt, base)).files).not.toContain('.cursor/hooks.json');
    expect(await isTracked(wt, 'a.txt')).toBe(true);
    expect(await isTracked(wt, '.cursor/hooks.json')).toBe(false);

    // 지운 worktree를 같은 브랜치로 다시 만들 수 있다 (W-4).
    await fs.rm(wt, { recursive: true, force: true });
    await createWorktree(repo, ws.worktree, ws.branch);
    expect(existsSync(path.join(wt, 'a.txt'))).toBe(true);
  });
});

describe('docHistory (D-2)', () => {
  it('uses the commit date for clean files and the file date for changed or untracked ones', async () => {
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
    const run = gitInit(repo);
    await fs.writeFile(path.join(repo, 'docs/api.md'), 'a');
    await fs.writeFile(path.join(repo, 'docs/erd.md'), 'e');
    run('add', '.');
    execFileSync('git', ['commit', '-qm', 'init'], {
      cwd: repo,
      env: { ...process.env, GIT_COMMITTER_DATE: '2026-09-23T12:00:00', GIT_AUTHOR_DATE: '2026-09-23T12:00:00' },
    });
    await fs.writeFile(path.join(repo, 'docs/erd.md'), 'changed');
    await fs.writeFile(path.join(repo, 'docs/new.md'), 'n');

    const h = await docHistory(repo, ['docs/api.md', 'docs/erd.md', 'docs/new.md', 'docs/missing.md']);
    const today = localDate(new Date());
    expect(h).toEqual({ branch: 'main', dates: { 'docs/api.md': '2026-09-23', 'docs/erd.md': today, 'docs/new.md': today } });
  });

  it('falls back to file dates outside Git', async () => {
    await fs.writeFile(path.join(tmp, 'a.md'), 'a');
    expect(await docHistory(tmp, ['a.md'])).toEqual({ branch: undefined, dates: { 'a.md': localDate(new Date()) } });
  });
});

describe('process', () => {
  it('streams lines, logs output, and reports exit', async () => {
    const lines: string[] = [];
    const log = path.join(tmp, 'out.jsonl');
    const proc = await spawnAgent({
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({a:1})); process.stdout.write("tail"); console.error("warn")'],
      cwd: tmp,
      env: process.env,
      logFile: log,
      onLine: (l) => lines.push(l),
    });
    const res = await proc.exited;
    expect(res.code).toBe(0);
    expect(res.stderrTail).toBe('warn');
    expect(lines).toEqual(['{"a":1}', 'tail']);
    expect(await fs.readFile(log, 'utf8')).toBe('{"a":1}\ntail');
  });

  it('stops with SIGINT/SIGTERM and times out on a stubborn process (R-2)', async () => {
    const base = { cwd: tmp, env: process.env, logFile: path.join(tmp, 'l'), onLine: () => undefined };
    const polite = await spawnAgent({ ...base, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] });
    expect(await isProcessAlive(polite.pid, polite.startedAt)).toBe(true);
    expect(await polite.stop(2000)).toBe('exited');
    expect(await isProcessAlive(polite.pid, polite.startedAt)).toBe(false);

    // 신호 처리기를 등록한 뒤 찍는 ready 줄을 받으면 바로 중지해 본다.
    let ready!: () => void;
    const isReady = new Promise<void>((r) => (ready = r));
    const stubborn = await spawnAgent({
      ...base,
      onLine: (line: string) => line.trim() === 'ready' && ready(),
      command: process.execPath,
      args: ['-e', 'process.on("SIGINT",()=>{});process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'],
    });
    await isReady;
    expect(await stubborn.stop(400)).toBe('timeout');
    process.kill(stubborn.pid, 'SIGKILL');
  });

  it('detects PID reuse by start time (V-1)', async () => {
    expect(await isProcessAlive(process.pid, new Date(Date.now() - 3600_000).toISOString())).toBe(false);
  });
});

describe('hook config (E-8)', () => {
  const cmd = hookCommand('/usr/bin/node', false, '/ext/dist/hook.js', 'claude', '/repo/.agent-board/local/inbox');

  it('keeps existing hooks and replaces only ours', () => {
    const existing = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
    const once = mergeMatcherHooks(existing, [['Stop'], ['PostToolUse', 'Edit']], cmd);
    const twice = mergeMatcherHooks(once, [['Stop'], ['PostToolUse', 'Edit']], cmd);
    expect(twice).toEqual(once);
    expect(once.model).toBe('x');
    const stop = (once.hooks as Record<string, { hooks: { command: string }[] }[]>).Stop!;
    expect(stop.map((g) => g.hooks[0]!.command)).toEqual(['say done', cmd]);
    expect(cmd).toContain(HOOK_MARKER);
  });

  it('writes cursor hooks.json format', () => {
    const merged = mergeCursorHooks({ hooks: { stop: [{ command: 'other' }] } }, cmd);
    expect(merged.version).toBe(1);
    expect((merged.hooks as Record<string, unknown[]>).stop).toEqual([{ command: 'other' }, { command: cmd }]);
  });

  it('installs into the project folder', async () => {
    const file = await installHooks(tmp, 'codex', cmd);
    expect(file).toBe(path.join(tmp, '.codex', 'hooks.json'));
    const json = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(Object.keys(json.hooks)).toContain('SessionStart');
  });
});

describe('hook script → inbox → store', () => {
  it('writes stdin JSON to the inbox and the store reads it', async () => {
    const script = path.resolve('dist/hook.js');
    if (!existsSync(script)) return; // `npm run build` 후에 검증된다.
    const inbox = path.join(tmp, 'local', 'inbox');
    const res = spawnSync(process.execPath, [script, 'claude', inbox], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'S' }),
      env: { ...process.env, AGENT_BOARD_RUN_ID: '3', AGENT_BOARD_CARD_ID: 'TASK-2' },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.toString()).toBe('');
    const store = new RunStore(path.join(tmp, 'local'));
    const [item] = await store.readInbox();
    expect(item).toMatchObject({ tool: 'claude', runId: '3', cardId: 'TASK-2', input: { session_id: 'S' } });
    await store.removeInbox(item!);
    expect(await store.readInbox()).toEqual([]);
  });
});

describe('hook script outbox (E-12)', () => {
  const script = path.resolve('dist/hook.js');
  const run = (tool: string, inbox: string, input: unknown, env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [script, tool, inbox], { input: JSON.stringify(input), env: { ...process.env, ...env } });

  it('delivers queued messages as additional context once', async () => {
    if (!existsSync(script)) return;
    const local = path.join(tmp, 'local');
    const store = new RunStore(local);
    await store.pushOutbox('claude', 'S', 'one');
    await store.pushOutbox('claude', 'S', 'two');
    // 맥락을 넣을 수 없는 이벤트는 알림을 남겨 둔다.
    expect(run('claude', store.inboxDir, { hook_event_name: 'Stop', session_id: 'S' }).stdout.toString()).toBe('');
    const out = run('claude', store.inboxDir, { hook_event_name: 'PostToolUse', session_id: 'S' }).stdout.toString();
    expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'one\n\ntwo' } });
    expect(run('claude', store.inboxDir, { hook_event_name: 'PostToolUse', session_id: 'S' }).stdout.toString()).toBe('');

    await store.pushOutbox('cursor', 'C', 'hi');
    expect(JSON.parse(run('cursor', store.inboxDir, { hook_event_name: 'postToolUse', conversation_id: 'C' }).stdout.toString())).toEqual({
      additional_context: 'hi',
    });
  });

  it('marks sessions started by the board itself', async () => {
    if (!existsSync(script)) return;
    const store = new RunStore(path.join(tmp, 'local'));
    run('codex', store.inboxDir, { hook_event_name: 'SessionStart', session_id: 'X' }, { AGENT_BOARD_INTERNAL: '1' });
    expect((await store.readInbox())[0]).toMatchObject({ internal: true });
  });
});

describe('RunStore (H-5)', () => {
  const now = () => new Date().toISOString();
  const run = () => ({
    runId: '1', cardId: 'TASK-1', role: 'implementer' as const, tool: 'claude' as const, status: 'waiting' as const,
    startedAt: now(), inputVersions: {}, lastSeenAt: now(), lastSeq: {}, statusVersionAtStart: 0,
  });

  it('replays the event log on top of the snapshot', async () => {
    const store = new RunStore(tmp);
    await store.saveRuns({ runs: [run()], seenEventIds: [] });
    const ev: AgentEvent = { eventId: 'e1', type: 'run.started', tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq: 0, occurredAt: now() };
    await store.appendEvent(ev);
    await store.appendEvent(ev);
    const state = await store.loadRuns();
    expect(state.runs[0]!.status).toBe('running');
    expect(state.seenEventIds).toEqual(['e1']);
  });

  it('writes only the last applied event to runs.json and replays just what came after it', async () => {
    const store = new RunStore(tmp);
    const ev = (eventId: string, type: AgentEvent['type'], seq: number): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt: now(),
    });
    // e1은 이미 적용된 상태로 저장, e2는 그 뒤에 로그에만 쌓였다.
    await store.appendEvent(ev('e1', 'run.started', 0));
    await store.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: ['e1'], lastEventId: 'e1' });
    await store.appendEvent(ev('e2', 'run.ended', 1));
    const file = await fs.readFile(path.join(tmp, 'runs.json'), 'utf8');
    expect(file).not.toContain('seenEventIds');
    expect(file).toContain('"lastEventId": "e1"');
    const state = await store.loadRuns();
    expect(state.runs[0]!.status).toBe('ended');
    expect(state.lastEventId).toBe('e2');
    // 실행 중 중복 거르기용 목록은 메모리에 다시 채워진다.
    expect(state.seenEventIds).toEqual(['e1', 'e2']);
  });

  it('drops events older than the retention period and sweeps stale temp files', async () => {
    const store = new RunStore(tmp);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, occurredAt: string): AgentEvent => ({ eventId, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt });
    await store.appendEvent(ev('old', old));
    await store.appendEvent(ev('new', now()));
    const stale = path.join(tmp, '.runs.json.abc123.tmp');
    const fresh = path.join(tmp, '.runs.json.def456.tmp');
    await fs.writeFile(stale, 'x');
    await fs.writeFile(fresh, 'x');
    const hourAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await fs.utimes(stale, hourAgo, hourAgo);
    await store.loadRuns();
    expect((await store.loadEvents()).map((e) => e.eventId)).toEqual(['new']);
    await expect(fs.access(stale)).rejects.toThrow();
    await expect(fs.access(fresh)).resolves.toBeUndefined();
  });

  it('applies events after the boundary before dropping old ones, so an unapplied 40-day-old end event is not lost', async () => {
    const store = new RunStore(tmp);
    const old = (d: number) => new Date(Date.now() - d * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, type: AgentEvent['type'], seq: number, occurredAt: string): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt,
    });
    await store.appendEvent(ev('e1', 'run.started', 0, old(50)));
    await store.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: [], lastEventId: 'e1' });
    // 보드를 열지 않은 사이 쌓인 종료 이벤트(40일 전)
    await store.appendEvent(ev('e2', 'run.ended', 1, old(40)));
    const state = await store.loadRuns();
    expect(state.runs[0]!.status).toBe('ended');
    // 반영한 뒤 로그를 줄이되, 경계 이벤트(e2)는 남긴다.
    expect((await store.loadEvents()).map((e) => e.eventId)).toEqual(['e2']);
    expect(await fs.readFile(path.join(tmp, 'runs.json'), 'utf8')).toContain('"lastEventId": "e2"');
    // 다시 불러와도 그대로다(다시 적용하지 않는다).
    expect((await store.loadRuns()).runs[0]!.status).toBe('ended');
  });

  // 알려진 한계(2단계 → 7단계 SQLite에서 해결): 창마다 runs.json 전체를 덮어쓰므로,
  // 오래된 종료 이벤트를 못 본 창이 저장하면 완료 상태가 사라진다. 지금은 실패가 기대값이다.
  // 7단계에서 이 테스트가 통과하면 `it.fails`를 `it`으로 바꾸고 2단계를 완료 처리한다.
  it.fails('KNOWN LIMIT (step 7): a stale window does not overwrite an end event another window applied and pruned', async () => {
    const old = (d: number) => new Date(Date.now() - d * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, type: AgentEvent['type'], seq: number, occurredAt: string, extra: Partial<AgentEvent> = {}): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt, ...extra,
    });
    const writer = new RunStore(tmp);
    await writer.appendEvent(ev('e1', 'run.started', 0, old(50)));
    await writer.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: [], lastEventId: 'e1' });
    // 창 B가 먼저 연다: 실행 중으로 기억한다.
    const b = new RunStore(tmp);
    let stateB = await b.loadRuns();
    expect(stateB.runs[0]!.status).toBe('running');
    // 그 사이 40일 전 종료 이벤트와 새 이벤트가 쌓이고, 창 A가 열어 반영한 뒤 오래된 종료 이벤트를 정리한다.
    await writer.appendEvent(ev('e2', 'run.ended', 1, old(40)));
    await writer.appendEvent(ev('e3', 'turn.started', 1, new Date().toISOString(), { cardId: undefined, runId: undefined, source: 'hook', toolSessionId: 'X' }));
    const a = new RunStore(tmp);
    expect((await a.loadRuns()).runs[0]!.status).toBe('ended');
    // 창 B가 이벤트를 하나 붙이고(runService.dispatch와 같은 순서) 자기 상태를 저장한다.
    const e4 = ev('e4', 'turn.started', 2, new Date().toISOString(), { cardId: undefined, runId: undefined, source: 'hook', toolSessionId: 'Y' });
    const { end, foreign } = await b.appendEvent(e4);
    for (const f of foreign) stateB = applyEvent(stateB, f).state;
    stateB = { ...applyEvent(stateB, e4).state, lastEventOffset: end };
    await b.saveRuns(stateB);
    // 다시 열면 완료 상태가 남아 있어야 한다.
    expect((await new RunStore(tmp).loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('legacy runs.json with no new events still gets a boundary, so the next load does not replay', async () => {
    const store = new RunStore(tmp);
    const e1: AgentEvent = { eventId: 'e1', type: 'run.started', tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq: 0, occurredAt: now() };
    await store.appendEvent(e1);
    await fs.writeFile(path.join(tmp, 'runs.json'), JSON.stringify({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: ['e1'] }, null, 2));
    await store.loadRuns();
    const saved = JSON.parse(await fs.readFile(path.join(tmp, 'runs.json'), 'utf8')) as { lastEventId?: string; seenEventIds?: unknown };
    expect(saved.lastEventId).toBe('e1');
    expect(saved.seenEventIds).toBeUndefined();
  });

  it('keeps lines appended while the log is being rewritten, and never cuts a half-written line', async () => {
    const store = new RunStore(tmp);
    const file = path.join(tmp, 'events.jsonl');
    const line = (id: string, occurredAt: string) =>
      `${JSON.stringify({ eventId: id, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt })}\n`;
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    // 끝에 반쯤 쓰인 줄이 있는 상태로 불러오면, 그 줄은 읽지도 자르지도 않는다.
    const half = line('late', now());
    await fs.writeFile(file, line('old', old) + line('keep', now()) + half.slice(0, 20));
    await store.loadRuns();
    // 그사이 나머지 반쪽이 마저 쓰였다고 치자.
    await fs.appendFile(file, half.slice(20));
    expect((await store.loadEvents()).map((e) => e.eventId)).toEqual(['keep', 'late']);
  });

  it('a duplicated ID (A → B → A) does not pull the boundary back and re-apply B', async () => {
    const store = new RunStore(tmp);
    const ev = (eventId: string, type: AgentEvent['type'], seq: number): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt: now(),
    });
    await store.appendEvent(ev('A', 'run.started', 0));
    await store.appendEvent(ev('B', 'input.required', 1));
    await store.appendEvent(ev('A', 'run.started', 0));
    // B까지 반영된 상태(승인 대기)에서 경계를 마지막 A로 저장했다.
    await store.saveRuns({ runs: [{ ...run(), status: 'input_required', lastSeq: { runner: 1 } }], seenEventIds: [], lastEventId: 'A' });
    // 사용자가 그 뒤 승인 대기를 직접 풀었다고 치자(B가 다시 적용되면 승인 대기로 돌아간다).
    const saved = JSON.parse(await fs.readFile(path.join(tmp, 'runs.json'), 'utf8')) as { runs: { status: string; lastSeq: unknown }[] };
    saved.runs[0]!.status = 'running';
    saved.runs[0]!.lastSeq = {};
    await fs.writeFile(path.join(tmp, 'runs.json'), JSON.stringify(saved));
    expect((await store.loadRuns()).runs[0]!.status).toBe('running');
  });

  it('keeps a half-written line longer than 64KiB when the log is shrunk', async () => {
    const store = new RunStore(tmp);
    const file = path.join(tmp, 'events.jsonl');
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const line = (id: string, occurredAt: string, pad = '') =>
      `${JSON.stringify({ eventId: id, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt, payload: { prompt: pad } })}\n`;
    const big = line('big', now(), 'x'.repeat(80 * 1024));
    await fs.writeFile(file, line('old', old) + line('keep', now()) + big.slice(0, 70 * 1024));
    await store.loadRuns();
    await fs.appendFile(file, big.slice(70 * 1024));
    expect((await store.loadEvents()).map((e) => e.eventId)).toEqual(['keep', 'big']);
  });

  it('events appended while the log is being shrunk are not lost (append and rewrite share a lock)', async () => {
    const store = new RunStore(tmp);
    const other = new RunStore(tmp); // 같은 폴더를 연 다른 창
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, occurredAt: string): AgentEvent => ({ eventId, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt });
    for (let i = 0; i < 50; i++) await store.appendEvent(ev(`old${i}`, old));
    await store.appendEvent(ev('keep', now()));
    const late = Array.from({ length: 30 }, (_, i) => `late${i}`);
    await Promise.all([store.loadRuns(), ...late.map((id) => other.appendEvent(ev(id, now())))]);
    const ids = (await store.loadEvents()).map((e) => e.eventId);
    for (const id of late) expect(ids).toContain(id);
    expect(ids.some((id) => id.startsWith('old'))).toBe(false);
    await expect(fs.access(path.join(tmp, 'events.jsonl.lock'))).rejects.toThrow();
  });

  it('two windows shrinking the log at the same time do not lose events appended in between', async () => {
    const a = new RunStore(tmp);
    const b = new RunStore(tmp);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, occurredAt: string): AgentEvent => ({ eventId, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt });
    for (let i = 0; i < 40; i++) await a.appendEvent(ev(`old${i}`, old));
    await a.appendEvent(ev('keep', now()));
    const late = Array.from({ length: 20 }, (_, i) => `late${i}`);
    // 두 창이 동시에 불러오고(정리), 그사이 이벤트가 계속 붙는다.
    await Promise.all([a.loadRuns(), ...late.slice(0, 10).map((id) => b.appendEvent(ev(id, now()))), b.loadRuns(), ...late.slice(10).map((id) => a.appendEvent(ev(id, now())))]);
    const ids = (await a.loadEvents()).map((e) => e.eventId);
    for (const id of late) expect(ids).toContain(id);
    expect(ids).toContain('keep');
  });

  it('when the snapshot covered only the first A, B in "A → B → A" is still applied (boundary by line position)', async () => {
    const store = new RunStore(tmp);
    const ev = (eventId: string, type: AgentEvent['type'], seq: number): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt: now(),
    });
    const { end: endA } = await store.appendEvent(ev('A', 'run.started', 0));
    await store.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: [], lastEventId: 'A', lastEventOffset: endA });
    // 그 뒤 다른 창이 B(종료)와 중복 A를 덧붙였다.
    await store.appendEvent(ev('B', 'run.ended', 1));
    await store.appendEvent(ev('A', 'run.started', 0));
    expect((await store.loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('a half-written line cut inside a multi-byte (Korean) character keeps its exact bytes through a shrink', async () => {
    const store = new RunStore(tmp);
    const file = path.join(tmp, 'events.jsonl');
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString();
    const line = (id: string, occurredAt: string, prompt = '') =>
      Buffer.from(`${JSON.stringify({ eventId: id, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt, payload: { prompt } })}\n`, 'utf8');
    const korean = line('ko', now(), '한글로 된 요청입니다');
    // '한' 같은 글자는 3바이트다. 글자 중간에서 자른다.
    const cut = korean.indexOf(Buffer.from('글', 'utf8')) + 1;
    await fs.writeFile(file, Buffer.concat([line('old', old), line('keep', now()), korean.subarray(0, cut)]));
    await store.loadRuns();
    await fs.appendFile(file, korean.subarray(cut));
    const events = await store.loadEvents();
    expect(events.map((e) => e.eventId)).toEqual(['keep', 'ko']);
    expect(events[1]!.payload?.prompt).toBe('한글로 된 요청입니다');
  });

  it('a window appending after another window gets the other window\'s events first (so its boundary skips nothing)', async () => {
    const a = new RunStore(tmp);
    const b = new RunStore(tmp);
    const ev = (eventId: string): AgentEvent => ({ eventId, type: 'run.ended', tool: 'claude', cardId: 'TASK-1', runId: eventId, source: 'runner', seq: 1, occurredAt: now() });
    await a.loadRuns();
    await b.loadRuns();
    await a.appendEvent(ev('fromA'));
    const res = await b.appendEvent(ev('fromB'));
    expect(res.foreign.map((e) => e.eventId)).toEqual(['fromA']);
    // 그 뒤 A가 덧붙이면 B의 이벤트를 받는다.
    expect((await a.appendEvent(ev('fromA2'))).foreign.map((e) => e.eventId)).toEqual(['fromB']);
  });

  it('two windows loading at once: the later one reads the snapshot saved by the earlier one', async () => {
    const a = new RunStore(tmp);
    const b = new RunStore(tmp);
    const old = (d: number) => new Date(Date.now() - d * 24 * 60 * 60_000).toISOString();
    const ev = (eventId: string, type: AgentEvent['type'], seq: number, occurredAt: string): AgentEvent => ({
      eventId, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt,
    });
    const { end } = await a.appendEvent(ev('e1', 'run.started', 0, old(50)));
    await a.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: [], lastEventId: 'e1', lastEventOffset: end });
    await a.appendEvent(ev('e2', 'run.ended', 1, old(40)));
    await Promise.all([a.loadRuns(), b.loadRuns()]);
    expect((await new RunStore(tmp).loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('line positions are counted in raw bytes, so a broken UTF-8 line before the boundary does not shift it', async () => {
    const store = new RunStore(tmp);
    const file = path.join(tmp, 'events.jsonl');
    const json = (id: string, type: AgentEvent['type'], seq: number) =>
      Buffer.from(`${JSON.stringify({ eventId: id, type, tool: 'claude', cardId: 'TASK-1', runId: '1', source: 'runner', seq, occurredAt: now() })}\n`, 'utf8');
    // 깨진 바이트(0xff 0xfe)가 문자열 안에 든 줄. 문자열로 읽으면 U+FFFD(3바이트)가 되어 길이가 달라진다.
    const broken = Buffer.concat([Buffer.from(`{"eventId":"X","type":"tool.used","tool":"claude","cardId":"TASK-1","runId":"1","source":"runner","seq":0,"occurredAt":"${now()}","payload":{"prompt":"`), Buffer.from([0xff, 0xfe]), Buffer.from('"}}\n')]);
    const a1 = json('A', 'run.started', 0);
    await fs.writeFile(file, Buffer.concat([broken, a1, json('B', 'run.ended', 1), json('A', 'run.started', 0)]));
    // 첫 A까지 반영한 스냅샷(바이트 위치로 저장)
    await store.saveRuns({ runs: [{ ...run(), status: 'running', lastSeq: { runner: 0 } }], seenEventIds: [], lastEventId: 'A', lastEventOffset: broken.length + a1.length });
    expect((await store.loadRuns()).runs[0]!.status).toBe('ended');
  });

  it('a lock left by a dead process is cleared, and the lock file is removed after use', async () => {
    const store = new RunStore(tmp);
    const lock = path.join(tmp, 'events.jsonl.lock');
    await fs.writeFile(lock, 'someone-dead');
    const past = new Date(Date.now() - 10 * 60_000);
    await fs.utimes(lock, past, past);
    await store.appendEvent({ eventId: 'x', type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt: now() });
    await expect(fs.access(lock)).rejects.toThrow();
  });

  it('drops entries left by the relink loop and rewrites both files (legacy runs.json with seenEventIds)', async () => {
    const store = new RunStore(tmp);
    const looped = 'h:1:linked:linked:linked';
    // 예전 형식: 처리한 ID 목록을 runs.json에 한 줄씩 담았다.
    await fs.writeFile(path.join(tmp, 'runs.json'), JSON.stringify({ runs: [], seenEventIds: ['h:0', 'h:1:linked', looped] }, null, 2));
    const ev = (eventId: string, prompt?: string): AgentEvent => ({
      eventId, type: 'turn.started', tool: 'claude', toolSessionId: 'S', source: 'hook', seq: 1, occurredAt: now(),
      ...(prompt ? { payload: { prompt } } : {}),
    });
    await store.appendEvent(ev('h:2', 'why does :linked:linked repeat?'));
    await store.appendEvent(ev(looped));
    await store.appendEvent(ev(`${looped}:linked`));

    const state = await store.loadRuns();
    expect(state.seenEventIds).toEqual(['h:0', 'h:1:linked', 'h:2']);
    expect((await store.loadEvents()).map((e) => e.eventId)).toEqual(['h:2']);
    const rewritten = await fs.readFile(path.join(tmp, 'runs.json'), 'utf8');
    expect(rewritten).not.toContain(looped);
    // 새 형식으로 다시 저장된다(ID 목록 없이 마지막 이벤트만).
    expect(rewritten).not.toContain('seenEventIds');
    expect(rewritten).toContain('"lastEventId": "h:2"');
  });
});

describe('parseReview', () => {
  it('reads the last JSON block', () => {
    const text = 'blah\n```json\n{"verdict":"x"}\n```\nmore\n```json\n{"verdict":"changes_requested","findings":[{"file":"a.ts","line":3,"message":"fix"},{"message":""}]}\n```';
    expect(parseReview(text)).toEqual({ verdict: 'changes_requested', findings: [{ file: 'a.ts', line: 3, message: 'fix' }] });
    expect(parseReview('no block')).toBeUndefined();
  });
});

describe('parseReport', () => {
  it('reads the report fields and drops malformed ones', () => {
    const text = '작업했어요.\n```json\n{"result":" add 함수 추가 ","remaining":["E2E",""],"checks":[{"command":"npm test","outcome":"pass","detail":"4/4"},{"command":"e2e","outcome":"?"},{"outcome":"pass"}]}\n```';
    expect(parseReport(text)).toEqual({
      result: 'add 함수 추가',
      remaining: ['E2E'],
      blocker: undefined,
      checks: [
        { command: 'npm test', outcome: 'pass', detail: '4/4' },
        { command: 'e2e', outcome: 'not_run', detail: undefined },
      ],
    });
    expect(parseReport('```json\n{"verdict":"pass"}\n```')).toBeUndefined();
    expect(parseReport('no block')).toBeUndefined();
  });

  it('reads review severity', () => {
    const text = '```json\n{"verdict":"changes_requested","findings":[{"message":"a","severity":"high"},{"message":"b","severity":"urgent"}]}\n```';
    expect(parseReview(text)!.findings.map((f) => f.severity)).toEqual(['high', undefined]);
  });
});

describe('envWithBinary', () => {
  it('drops ELECTRON_RUN_AS_NODE and puts the CLI folder first', async () => {
    const { envWithBinary } = await import('../../src/runner/tools');
    process.env.ELECTRON_RUN_AS_NODE = '1';
    const env = envWithBinary('/opt/x/bin/claude', { AGENT_BOARD_RUN_ID: '1' });
    delete process.env.ELECTRON_RUN_AS_NODE;
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.PATH!.split(path.delimiter)[0]).toBe('/opt/x/bin');
    expect(env.AGENT_BOARD_RUN_ID).toBe('1');
  });
});
