// RunService를 가짜 에이전트로 실행·중지해 본다. (runService.test.ts에서 나눔)

import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { state, repo, board, service, waitFor, runsOf, newCard } from './runServiceHarness';

describe('RunService with a fake agent', () => {
  it('detects tools and their capabilities (T-3, E-4)', () => {
    const claude = service.tools().find((t) => t.id === 'claude')!;
    expect(claude).toMatchObject({ installed: true, version: '9.9.9 (Fake)' });
    expect(service.tools().find((t) => t.id === 'cursor')!.capabilities.readOnly).toBe(false);
  });

  it('runs the implementer in the card worktree and records the run (E-1, E-2, W-1)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    // 종료 후 변경 사항 수집(afterRun)까지 기다린다.
    const run = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));

    const worktree = path.resolve(repo.root, '../repo-worktrees/TASK-1');
    expect(board.getCard(card.id)!.workspace).toEqual({ branch: 'task/TASK-1', worktree: '../repo-worktrees/TASK-1' });
    expect(run.summary).toContain('Implemented');
    expect(run.verification).toBe('fake tests passed');
    expect(run.changes?.some((f) => f.startsWith('impl-'))).toBe(true);
    expect(run.diff).toBeDefined();
    expect(run.toolSessionId).toBeDefined();
    expect(existsSync(run.transcriptPath!)).toBe(true);
    expect(Object.keys(run.inputVersions)).toEqual(
      expect.arrayContaining(['.agent-board/tasks/TASK-1/plan.md', '.agent-board/tasks/TASK-1/spec.md']),
    );
    // P-5: 에이전트가 plan.md 항목을 체크했다.
    expect(await board.progress(card.id)).toEqual({ done: 1, total: 1 });

    const calls = await Promise.all(
      (await fs.readdir(state)).filter((f) => f.startsWith('call-')).map(async (f) => JSON.parse(await fs.readFile(path.join(state, f), 'utf8'))),
    );
    expect(calls[0].cwd).toBe(worktree);
    expect(calls[0].env).toEqual({ run: '1', card: 'TASK-1' });

    const view = await service.runs(card.id);
    expect(view.sessions.implementer).toContain(run.toolSessionId);
    // M-4: 실행 후 문서가 바뀌면 표시된다.
    expect(view.runs[0]!.inputChanged).toBe(true);
  });

  it('resumes the bound session (E-5)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    const first = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    await service.startRun(card.id, 'implementer', { resume: true });
    const second = await waitFor(async () => (await runsOf(card.id)).find((r) => r.runId === '2' && r.status === 'ended' && r.diff !== undefined));
    expect(second.toolSessionId).toBe(first.toolSessionId);
  });

  it('marks failures as error with stderr (R-1)', async () => {
    await fs.writeFile(path.join(state, 'mode'), 'fail');
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    const run = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'error'));
    expect(run.statusDetail).toContain('fake failure');
  });

  it('stops a running agent (6.1, R-2)', async () => {
    await fs.writeFile(path.join(state, 'mode'), 'hang');
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'running' && r.toolSessionId));
    expect(service.hasActiveRun(card.id)).toBe(true);
    await service.stopAll(board.getCard(card.id)!);
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'stopped'));
    expect(service.hasActiveRun(card.id)).toBe(false);
  });

  it('shows the real result when the agent exits after the stop timeout (R-2, 6.1)', async () => {
    await fs.writeFile(path.join(state, 'mode'), 'slowstop');
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    // 에이전트의 첫 출력을 받은 뒤(신호 처리기 등록 후)에 중단한다.
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.lastSeq.stream !== undefined));
    await service.stopRun(card.id, 'implementer');
    expect(service.runStatus(card.id)).toEqual({ implementer: 'unknown' });
    await waitFor(() => service.runStatus(card.id).implementer === 'stopped');
  });

  it('starts only one run on repeated clicks (spec 7)', async () => {
    await fs.writeFile(path.join(state, 'mode'), 'hang');
    const card = await newCard({ implementer: 'claude' });
    await Promise.all([
      service.startRun(card.id, 'implementer', { resume: false }),
      service.startRun(card.id, 'implementer', { resume: false }),
    ]);
    expect(service.hasActiveRun(card.id)).toBe(true);
    expect((await runsOf(card.id)).length).toBe(1);
    await service.stopAll(board.getCard(card.id)!);
  });

});
