// 실행 복구, 세션 연결, 카드에서 세션 열기. (runService.test.ts에서 나눔)

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { RunService } from '../../src/runner/runService';
import { RunStore } from '../../src/runner/runStore';
import { stub } from '../stubs/vscode';
import { FAKE, repo, board, service, waitFor, runsOf, newCard } from './runServiceHarness';

describe('recovery and sessions', () => {
  it('marks a run whose process vanished as unknown (V-1, V-2)', async () => {
    const card = await newCard({ implementer: 'claude' });
    const child = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => child.once('exit', r));
    const store = new RunStore(repo.localDir);
    const now = new Date().toISOString();
    await store.saveRuns({
      runs: [
        {
          runId: '1', cardId: card.id, role: 'implementer', tool: 'claude', status: 'running', startedAt: now,
          inputVersions: {}, lastSeenAt: now, lastSeq: {}, statusVersionAtStart: 0, process: { pid: child.pid!, startedAt: now },
        },
      ],
      seenEventIds: [],
    });
    const restarted = new RunService(board, store, '', () => ({ claude: FAKE }));
    await restarted.init();
    expect(restarted.runStatus(card.id)).toEqual({ implementer: 'unknown' });
    await restarted.handle({ type: 'resolveRun', dir: card.id, runId: '1', status: 'ended' });
    expect(restarted.runStatus(card.id)).toEqual({ implementer: 'ended' });
    restarted.dispose();
  });

  it('does not lose run history when hook events arrive before init', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    const store = new RunStore(repo.localDir);
    await fs.mkdir(store.inboxDir, { recursive: true });
    await fs.writeFile(
      path.join(store.inboxDir, '000000000000009-z.json'),
      JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input: { hook_event_name: 'Stop', session_id: 'X' } }),
    );
    const restarted = new RunService(board, store, '', () => ({ claude: FAKE }));
    await restarted.beforeReload(); // init 전 reload
    expect(await restarted.handle({ type: 'loadRuns', dir: card.id })).toBe(false);
    await restarted.init();
    expect((await runsOf(card.id)).length).toBe(1);
    expect(restarted.runStatus(card.id)).toEqual({ implementer: 'ended' });
    restarted.dispose();
  });

  it('links hook events from sessions started in a card worktree (E-8)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.handle({ type: 'createWorktree', dir: card.id });
    const worktree = path.resolve(repo.root, board.getCard(card.id)!.workspace!.worktree!);
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    const write = (name: string, input: unknown) =>
      fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input }));
    await write('000000000000001-a', { hook_event_name: 'SessionStart', session_id: 'EXT', cwd: path.join(worktree, 'src') });
    await write('000000000000002-b', { hook_event_name: 'Notification', session_id: 'EXT', notification_type: 'permission_prompt' });
    await write('000000000000003-c', { hook_event_name: 'SessionStart', session_id: 'LOST', cwd: '/somewhere/else' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'input_required' });
    expect((await runsOf(card.id))[0]).toMatchObject({ external: true, toolSessionId: 'EXT' });
    expect(service.unlinkedSessions()).toEqual([{ tool: 'claude', sessionId: 'LOST', cwd: '/somewhere/else' }]);
    expect(await fs.readdir(inbox)).toEqual([]);

    // 이미 세션이 있는 역할은 손으로 연 다른 세션에 빼앗기지 않는다.
    await write('000000000000004-d', { hook_event_name: 'SessionStart', session_id: 'HAND', cwd: worktree });
    await service.processInbox();
    expect((await runsOf(card.id)).filter((r) => r.toolSessionId === 'HAND')).toEqual([]);
    expect(service.unlinkedSessions().map((u) => u.sessionId)).toContain('HAND');

    // 다른 카드에 같은 세션을 연결할 수 없다 (E-6).
    const other = await newCard({ implementer: 'claude' });
    stub.answers = [{ label: other.id }, { role: 'implementer' }];
    await service.handle({ type: 'linkSession', tool: 'claude', sessionId: 'EXT' });
    expect(stub.messages.some((m) => m.text.includes('already bound to TASK-1'))).toBe(true);

    // 끝난 세션을 다시 이어 쓰면 새 회차로 기록되어 입력 필요 표시가 다시 뜬다.
    await write('000000000000005-e', { hook_event_name: 'SessionEnd', session_id: 'EXT' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'ended' });
    await write('000000000000006-f', { hook_event_name: 'UserPromptSubmit', session_id: 'EXT', prompt: '이어서' });
    await write('000000000000007-g', { hook_event_name: 'Stop', session_id: 'EXT' });
    await service.processInbox();
    // Stop은 승인 대기가 아니라 "응답 끝, 쉬는 중"이다.
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });

    // 같은 밀리초에 온 훅: 요청 → 파일 수정 → Stop. 뒤의 것이 늦은 이벤트로 버려지지 않고 쉬는 중으로 끝난다.
    await write('000000000000008-1-a', { hook_event_name: 'UserPromptSubmit', session_id: 'EXT', prompt: '또' });
    await write('000000000000008-2-b', { hook_event_name: 'PostToolUse', session_id: 'EXT', tool_name: 'Edit', tool_input: { file_path: 'a.ts' } });
    await write('000000000000008-3-c', { hook_event_name: 'Stop', session_id: 'EXT' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });
    // 같은 밀리초 안에서 먼저 쓰인 승인 요청(고해상도 시각이 작음)이 Stop보다 늦게, 다른 배치로 도착해도 되돌리지 않는다.
    await write('000000000000010-500-a', { hook_event_name: 'UserPromptSubmit', session_id: 'EXT', prompt: '한 번 더' });
    await write('000000000000010-900-c', { hook_event_name: 'Stop', session_id: 'EXT' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });
    await write('000000000000010-700-b', { hook_event_name: 'PermissionRequest', session_id: 'EXT', tool_name: 'Bash' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });
    // 더 이른 시각에 쓰인 승인 요청이 다음 배치로 늦게 도착해도 쉬는 중을 되돌리지 않는다.
    await write('000000000000007-z', { hook_event_name: 'PermissionRequest', session_id: 'EXT', tool_name: 'Bash' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });
    // 응답 뒤 한동안 입력이 없을 때 오는 idle_prompt 알림은 승인 대기로 바꾸지 않는다.
    await write('000000000000009-a', { hook_event_name: 'Notification', session_id: 'EXT', notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    await service.processInbox();
    expect(service.runStatus(card.id)).toEqual({ implementer: 'idle' });
    expect((await runsOf(card.id)).filter((r) => r.toolSessionId === 'EXT').length).toBe(2);
  });

  it('orders same-millisecond hooks per session, so another session cannot make them look late', async () => {
    const a = await newCard({ implementer: 'claude' });
    const b = await newCard({ implementer: 'claude' });
    await service.handle({ type: 'createWorktree', dir: a.id });
    await service.handle({ type: 'createWorktree', dir: b.id });
    const wa = path.resolve(repo.root, board.getCard(a.id)!.workspace!.worktree!);
    const wb = path.resolve(repo.root, board.getCard(b.id)!.workspace!.worktree!);
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    const write = (name: string, input: unknown) =>
      fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input }));
    await write('000000000000001-a', { hook_event_name: 'SessionStart', session_id: 'A', cwd: wa });
    await write('000000000000002-b', { hook_event_name: 'SessionStart', session_id: 'B', cwd: wb });
    await write('000000000000020-100-a', { hook_event_name: 'UserPromptSubmit', session_id: 'A', prompt: '작업' });
    await write('000000000000020-900-b', { hook_event_name: 'UserPromptSubmit', session_id: 'B', prompt: '작업' });
    await service.processInbox();
    expect(service.runStatus(a.id)).toEqual({ implementer: 'running' });
    // 같은 밀리초에 B의 훅(고해상도 시각 900)이 먼저 처리됐어도, A의 Stop(500)은 A 안에서 더 늦으므로 반영된다.
    await write('000000000000020-500-c', { hook_event_name: 'Stop', session_id: 'A' });
    await service.processInbox();
    expect(service.runStatus(a.id)).toEqual({ implementer: 'idle' });
    expect(service.runStatus(b.id)).toEqual({ implementer: 'running' });
  });
  it('shows the first request of unlinked sessions and can make a card from them or hide them', async () => {
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    const write = (name: string, input: unknown) =>
      fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input }));
    await write('000000000000001-a', { hook_event_name: 'SessionStart', session_id: 'NEW', cwd: '/elsewhere' });
    await write('000000000000002-b', { hook_event_name: 'UserPromptSubmit', session_id: 'NEW', cwd: '/elsewhere', prompt: '로그인 오류 고쳐줘\n자세히' });
    await write('000000000000003-c', { hook_event_name: 'SessionStart', session_id: 'NOISE', cwd: '/elsewhere' });
    await service.processInbox();
    expect(service.unlinkedSessions().find((u) => u.sessionId === 'NEW')?.prompt).toBe('로그인 오류 고쳐줘\n자세히');

    await service.handle({ type: 'unlinkedSession', action: 'dismiss', tool: 'claude', sessionId: 'NOISE' });
    await write('000000000000004-d', { hook_event_name: 'Stop', session_id: 'NOISE', cwd: '/elsewhere' });
    await service.processInbox();
    expect(service.unlinkedSessions().map((u) => u.sessionId)).toEqual(['NEW']);

    stub.answers = ['로그인 오류'];
    await service.handle({ type: 'unlinkedSession', action: 'newCard', tool: 'claude', sessionId: 'NEW' });
    const card = board.allCards().find((c) => c.title === '로그인 오류')!;
    expect((await runsOf(card.id))[0]).toMatchObject({ external: true, toolSessionId: 'NEW' });
    // 새 카드로 만들어도 세션이 시작된 폴더를 기록한다(터미널에서 이어 열 때 쓴다).
    expect((await new RunStore(repo.localDir).loadSessions())[card.id]?.implementer).toMatchObject({ sessionId: 'NEW', cwd: '/elsewhere' });
    expect(service.unlinkedSessions()).toEqual([]);
  });
  it('sends later events of a session picked for another card to that card (pickSession)', async () => {
    const first = await newCard({ implementer: 'claude' });
    const second = await newCard({ implementer: 'claude' });
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    const write = (name: string, input: unknown) =>
      fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input }));
    stub.answers = [{ label: first.id }, { role: 'implementer' }];
    await service.handle({ type: 'linkSession', tool: 'claude', sessionId: 'MOVE' });
    await write('000000000000001-a', { hook_event_name: 'UserPromptSubmit', session_id: 'MOVE', prompt: 'first' });
    await service.processInbox();

    // 이전 카드에서 연결을 풀고, 다음 카드에서 같은 세션을 고른다.
    await service.handle({ type: 'newSession', dir: first.id, role: 'implementer' });
    const spy = vi.spyOn(claudeAdapter, 'listSessions').mockResolvedValue([{ id: 'MOVE', updatedAt: new Date().toISOString() }]);
    stub.answers = [{ label: 'MOVE' }];
    await service.handle({ type: 'pickSession', dir: second.id, role: 'implementer' });
    spy.mockRestore();
    await write('000000000000002-b', { hook_event_name: 'Stop', session_id: 'MOVE', last_assistant_message: '두 번째 카드 작업' });
    await service.processInbox();

    const [old] = await runsOf(first.id);
    const [moved] = await runsOf(second.id);
    expect(old).toMatchObject({ status: 'ended' });
    expect(old!.summary).toBeUndefined();
    expect(moved).toMatchObject({ external: true, toolSessionId: 'MOVE', summary: '두 번째 카드 작업' });
  });

  it('links a session from outside the board without editing sessions.json (agentBoard.linkSession)', async () => {
    const card = await newCard({ implementer: 'claude' });
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    const write = (name: string, input: unknown) =>
      fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input }));
    await write('000000000000001-a', { hook_event_name: 'SessionStart', session_id: 'AGENT', cwd: '/somewhere/else' });
    await service.processInbox();
    expect(service.unlinkedSessions().map((u) => u.sessionId)).toEqual(['AGENT']);

    // 잘못된 인자, 없는 카드, 역할에 지정된 도구와 다른 도구는 연결하지 않는다.
    expect(await service.connectSession(card.id, 'owner', 'claude', 'AGENT')).toBe(false);
    expect(await service.connectSession('TASK-99', 'implementer', 'claude', 'AGENT')).toBe(false);
    expect(await service.connectSession(card.id, 'implementer', 'codex', 'AGENT')).toBe(false);
    expect(await new RunStore(repo.localDir).loadSessions()).toEqual({});

    expect(await service.connectSession(card.id, 'implementer', 'claude', 'AGENT')).toBe(true);
    expect(await new RunStore(repo.localDir).loadSessions()).toEqual({ [card.id]: { implementer: { tool: 'claude', sessionId: 'AGENT', cwd: '/somewhere/else' } } });
    expect(service.unlinkedSessions()).toEqual([]);
    expect(board.posted.some((m) => m.type === 'runs' && m.dir === card.id && m.sessions.implementer === 'Claude Code · AGENT')).toBe(true);

    // 연결 후 그 세션의 Hook 이벤트는 카드로 간다.
    await write('000000000000002-b', { hook_event_name: 'Stop', session_id: 'AGENT', last_assistant_message: '연결 확인' });
    await service.processInbox();
    expect((await runsOf(card.id))[0]).toMatchObject({ external: true, toolSessionId: 'AGENT', summary: '연결 확인' });

    // 다른 카드에 같은 세션을 연결할 수 없다 (E-6).
    const other = await newCard({ implementer: 'claude' });
    expect(await service.connectSession(other.id, 'implementer', 'claude', 'AGENT')).toBe(false);
  });
});

describe('opening a session from the card', () => {
  it('opens tool sessions in the tool and board runs in a terminal', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    const run = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    const worktree = path.resolve(repo.root, run.worktree!);

    // 보드가 실행한 CLI 세션은 worktree 터미널에서 이어 연다.
    stub.commands.add('claude-vscode.primaryEditor.open');
    await service.handle({ type: 'openSession', dir: card.id, tool: 'claude', sessionId: run.toolSessionId! });
    expect(stub.executed).toEqual([]);
    expect(stub.terminals).toEqual([expect.objectContaining({ cwd: worktree, text: [`${FAKE} --resume ${run.toolSessionId}`] })]);
    // 승인 요청으로 CLI가 이미 끝난 회차는 상태가 "입력 필요"여도 연다(기록된 상태가 아니라 실제 프로세스로 판단).
    const internals = service as unknown as { state: { runs: (typeof run)[] } };
    internals.state = {
      ...internals.state,
      runs: internals.state.runs.map((r) => (r.runId === run.runId ? { ...r, status: 'input_required', process: { pid: 2 ** 22 + 7, startedAt: new Date().toISOString() } } : r)),
    };
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
    expect(stub.terminals).toHaveLength(2);
    stub.terminals.pop();

    // 사용자가 도구에서 연 세션은 그 도구의 채팅 화면에서 연다.
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    // 사용자가 worktree 안의 하위 폴더에서 시작한 세션
    const sub = path.join(worktree, 'pkg');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(
      path.join(inbox, '000000000000001-x.json'),
      JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input: { hook_event_name: 'SessionStart', session_id: 'EXT', cwd: sub } }),
    );
    await service.handle({ type: 'newSession', dir: card.id, role: 'implementer' });
    await service.processInbox();
    await service.handle({ type: 'openSession', dir: card.id, tool: 'claude', sessionId: 'EXT' });
    expect(stub.executed).toEqual([['claude-vscode.primaryEditor.open', 'EXT']]);

    // "터미널에서 이어 하기"는 도구 화면이 있어도 역할에 연결된 세션을 터미널의 CLI로 연다.
    // CLI가 세션을 찾도록, 세션을 시작한 폴더에서 연다.
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
    expect(stub.executed).toHaveLength(1);
    expect(stub.terminals.at(-1)).toMatchObject({ cwd: sub, text: [`${FAKE} --resume EXT`] });
    // 연결된 세션이 없는 역할은 아무것도 열지 않는다.
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'reviewer' });
    expect(stub.terminals).toHaveLength(2);
    // 보드가 그 세션의 재개를 준비하는 동안에는 열지 않는다.
    const starting = (service as unknown as { starting: Set<string> }).starting;
    starting.add(`${card.id}#implementer`);
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
    expect(stub.terminals).toHaveLength(2);
    expect(stub.messages.at(-1)?.text).toContain('running this session');
    starting.delete(`${card.id}#implementer`);
    // 다른 창이 같은 세션으로 새 실행을 막 띄웠으면(이 창 메모리에는 없고 runs.json에만 있음) 열지 않는다.
    const store = new RunStore(repo.localDir);
    const onDisk = await store.peekRuns();
    const foreignRun = { ...onDisk[0]!, runId: 'other-window', toolSessionId: 'EXT', external: false, status: 'waiting' as const, startedAt: new Date().toISOString(), process: undefined };
    await fs.writeFile(path.join(repo.localDir, 'runs.json'), JSON.stringify({ runs: [...onDisk, foreignRun] }));
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
    expect(stub.terminals).toHaveLength(2);
    // 그 창의 프로세스가 살아 있으면 막고, 죽었으면 연다.
    const alive = { ...foreignRun, status: 'running' as const, process: { pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() } };
    await fs.writeFile(path.join(repo.localDir, 'runs.json'), JSON.stringify({ runs: [...onDisk, alive] }));
    await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
    expect(stub.terminals).toHaveLength(2);
    await fs.writeFile(path.join(repo.localDir, 'runs.json'), JSON.stringify({ runs: onDisk }));
    // 마지막 디스크 조회를 기다리는 사이 이 창에서 같은 세션의 새 실행이 프로세스를 띄웠으면 열지 않는다.
    const inner = service as unknown as { store: RunStore; state: { runs: unknown[] }; procs: Map<string, unknown> };
    let peeks = 0;
    const spy = vi.spyOn(inner.store, 'peekRuns').mockImplementation(async () => {
      peeks += 1;
      if (peeks === 2) {
        const fresh = { ...onDisk[0]!, runId: 'fresh', toolSessionId: 'EXT', external: false, status: 'running' as const };
        inner.state = { ...inner.state, runs: [...inner.state.runs, fresh] };
        inner.procs.set(`${card.id}#fresh`, {});
      }
      return [];
    });
    try {
      await service.handle({ type: 'openRoleTerminal', dir: card.id, role: 'implementer' });
      expect(peeks).toBe(2);
      expect(stub.terminals).toHaveLength(2);
    } finally {
      spy.mockRestore();
      inner.procs.delete(`${card.id}#fresh`);
      inner.state = { ...inner.state, runs: inner.state.runs.filter((r) => (r as { runId: string }).runId !== 'fresh') };
    }
    // 버튼은 역할의 도구가 아니라 연결된 세션의 도구를 알려 준다.
    expect((await service.runs(card.id)).sessionTools).toEqual({ implementer: 'claude' });
    stub.terminals.pop();

    // 도구 화면이 없으면(예: VS Code의 Cursor 세션) 터미널로 연다. CLI도 없으면 알린다.
    await service.handle({ type: 'openSession', dir: card.id, tool: 'cursor', sessionId: 'C1' });
    expect(stub.executed).toHaveLength(1);
    expect(stub.terminals).toHaveLength(1);
    expect(stub.messages.at(-1)?.text).toContain('CLI not found');
  });
});
