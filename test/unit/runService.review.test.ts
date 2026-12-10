// 리뷰 반복과 카드 상태 이동. (runService.test.ts에서 나눔)

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunStore } from '../../src/runner/runStore';
import { state, repo, board, service, waitFor, runsOf, newCard } from './runServiceHarness';

describe('RunService with a fake agent: review and card status', () => {
  it('passes review and completes the card automatically (K-2)', async () => {
    const card = await newCard({ implementer: 'claude', reviewer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended'));
    await fs.writeFile(path.join(state, 'verdicts.json'), JSON.stringify([{ verdict: 'pass', findings: [] }]));
    await service.handle({ type: 'requestReview', dir: card.id });
    const review = await waitFor(async () => (await runsOf(card.id)).find((r) => r.role === 'reviewer' && r.review));
    expect(review.reviewedRef).toMatch(/^[0-9a-f]{40}/);
    await waitFor(() => board.getCard(card.id)!.status === 'done');
    expect(service.reviewSummary(card.id)).toEqual({ lastPassed: true, rereviewRequired: false });

    // A-5: 리뷰 후 코드가 바뀌면 재리뷰 필요
    await fs.writeFile(path.resolve(repo.root, '../repo-worktrees/TASK-1/late.txt'), 'late');
    await service.refreshCodeRefs();
    expect(service.reviewSummary(card.id).rereviewRequired).toBe(true);
  });

  it('moves the card to In Progress and then Review as the implementer finishes the checklist (K-4)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    await waitFor(() => board.getCard(card.id)!.status === 'review');

    // 체크리스트가 남아 있으면 In Progress에 머문다.
    const partial = await newCard({ implementer: 'claude' }, '- [ ] one\n- [ ] two\n');
    await service.startRun(partial.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(partial.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    expect(board.getCard(partial.id)!.status).toBe('in_progress');
  });

  it('moves cards for sessions started outside the board, without overriding the user (K-3, K-4)', async () => {
    const card = await newCard({ implementer: 'claude' }, '- [ ] one\n');
    await service.handle({ type: 'createWorktree', dir: card.id });
    const cwd = path.resolve(repo.root, board.getCard(card.id)!.workspace!.worktree!);
    const inbox = new RunStore(repo.localDir).inboxDir;
    await fs.mkdir(inbox, { recursive: true });
    let n = 0;
    const hook = async (input: Record<string, unknown>) => {
      n += 1;
      const name = `${String(n).padStart(15, '0')}-k`;
      await fs.writeFile(path.join(inbox, `${name}.json`), JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input: { session_id: 'EXT', cwd, ...input } }));
      await service.processInbox();
    };
    const status = () => board.getCard(card.id)!.status;

    await hook({ hook_event_name: 'SessionStart' });
    expect(status()).toBe('todo');
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'start' });
    expect(status()).toBe('in_progress');

    // 요청 처리 중에 사용자가 카드를 옮기면 그 요청의 끝에서는 옮기지 않는다.
    await board.moveByUser(card.id, 'todo');
    await board.moveByUser(card.id, 'in_progress');
    await repo.writeTaskDoc(card.id, 'plan', '- [x] one\n');
    await hook({ hook_event_name: 'Stop' });
    expect(status()).toBe('in_progress');

    // 다음 요청부터는 다시 자동으로 옮긴다. 리뷰어가 없으면 Review에 머문다.
    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'next' });
    await hook({ hook_event_name: 'Stop' });
    expect(status()).toBe('review');
  });

  it('loops fix → re-review and stops at the iteration limit (A-6, A-7)', async () => {
    const card = await newCard({ implementer: 'claude', reviewer: 'claude' }, '- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n');
    await board.saveCard({ ...board.getCard(card.id)!, autoReview: true });
    const cr = (m: string) => ({ verdict: 'changes_requested', findings: [{ file: 'a.ts', line: 1, message: m }] });
    await fs.writeFile(path.join(state, 'verdicts.json'), JSON.stringify([cr('one'), cr('two'), cr('three')]));
    await service.handle({ type: 'requestReview', dir: card.id });
    const limited = await waitFor(
      async () => (await runsOf(card.id)).find((r) => r.role === 'reviewer' && r.status === 'input_required'),
      15000,
    );
    const runs = await runsOf(card.id);
    expect(runs.map((r) => `${r.role[0]}${r.loopIteration ?? 0}`)).toEqual(['r0', 'i1', 'r1', 'i2', 'r2']);
    expect(limited.statusDetail).toContain('2 iterations');
    expect(board.getCard(card.id)!.status).toBe('review');
    // 수정 회차는 구현자 세션을 이어서 실행한다.
    const fixes = runs.filter((r) => r.role === 'implementer');
    expect(fixes[1]!.toolSessionId).toBe(fixes[0]!.toolSessionId);
  }, 20000);

  it('stops the loop when the reviewer repeats the same findings (A-7)', async () => {
    const card = await newCard({ implementer: 'claude', reviewer: 'claude' });
    await board.saveCard({ ...board.getCard(card.id)!, autoReview: true });
    const same = { verdict: 'changes_requested', findings: [{ message: 'same thing' }] };
    await fs.writeFile(path.join(state, 'verdicts.json'), JSON.stringify([same, same]));
    await service.handle({ type: 'requestReview', dir: card.id });
    const stopped = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'input_required'), 15000);
    expect(stopped.statusDetail).toContain('same findings');
    expect((await runsOf(card.id)).length).toBe(3);
  }, 20000);
});
