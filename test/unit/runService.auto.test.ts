// 세션으로 카드를 자동으로 만들고 잇기 (E-9 ~ E-12). (runService.test.ts에서 나눔)

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunService } from '../../src/runner/runService';
import { RunStore } from '../../src/runner/runStore';
import { stub } from '../stubs/vscode';
import { FAKE, state, repo, board, waitFor, runsOf, newCard, makeStore } from './runServiceHarness';

describe('auto card creation and linking (E-9 ~ E-12)', () => {
  let auto: RunService;
  let store: RunStore;
  let seq = 0;

  const hook = async (input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    seq += 1;
    await fs.mkdir(store.inboxDir, { recursive: true });
    await fs.writeFile(
      path.join(store.inboxDir, `${String(seq).padStart(15, '0')}-x.json`),
      JSON.stringify({ tool: 'claude', receivedAt: new Date().toISOString(), input, ...extra }),
    );
  };
  const session = (id: string, prompt: string, cwd = repo.root) => [
    { hook_event_name: 'SessionStart', session_id: id, cwd },
    { hook_event_name: 'UserPromptSubmit', session_id: id, cwd, prompt },
  ];
  const outbox = async (id: string) => {
    const text = await fs.readFile(path.join(store.outboxDir, `claude-${id}.json`), 'utf8').catch(() => undefined);
    return text ? (JSON.parse(text) as { messages: string[] }).messages.join('\n') : undefined;
  };
  const classify = (v: unknown) => fs.writeFile(path.join(state, 'classify.json'), JSON.stringify(v));

  beforeEach(async () => {
    store = makeStore(repo.localDir);
    auto = new RunService(board, store, '', () => ({ claude: FAKE }), { autoCreate: () => true, matcherTool: () => 'claude' });
    await auto.init();
  });
  afterEach(() => auto.dispose());

  it('links the session even before the board sees the new card, without relinking forever', async () => {
    board.staleNewCards = true;
    await classify({ cardId: null, title: '로그 정리', intent: 'x', spec: [], plan: ['a'] });
    for (const input of session('S9', '로그 정리해줘')) await hook(input);
    await auto.processInbox();

    expect((await runsOf('TASK-1'))[0]).toMatchObject({ external: true, toolSessionId: 'S9' });
    const ids = (await store.loadEvents()).map((e) => e.eventId);
    expect(ids.some((id) => id.endsWith(':linked:linked'))).toBe(false);
    expect(ids.length).toBeLessThanOrEqual(4);
  });

  it('creates a Todo card from the first request of an unknown session', async () => {
    await classify({ cardId: null, title: '비밀번호 재설정', intent: '재설정 기능', spec: ['메일 링크'], plan: ['API', '화면'] });
    for (const input of session('S1', '비밀번호 재설정 기능 만들어줘')) await hook(input);
    await auto.processInbox();

    // 만든 카드는 Todo에서 시작하지만, 같은 요청으로 작업이 시작되므로 In Progress로 옮겨진다 (K-4).
    const card = board.getCard('TASK-1')!;
    expect(card).toMatchObject({ title: '비밀번호 재설정', status: 'in_progress', agents: { implementer: { tool: 'claude' } } });
    expect(await repo.readTaskDoc('TASK-1', 'intent')).toContain('> 비밀번호 재설정 기능 만들어줘');
    expect(await repo.readTaskDoc('TASK-1', 'plan')).toContain('- [ ] API\n- [ ] 화면');
    expect(await board.progress('TASK-1')).toEqual({ done: 0, total: 2 });
    // 첫 요청 전에 온 SessionStart도 연결 뒤에 반영된다.
    expect(auto.runStatus('TASK-1')).toEqual({ implementer: 'running' });
    expect((await runsOf('TASK-1'))[0]).toMatchObject({ external: true, toolSessionId: 'S1' });
    expect(await outbox('S1')).toContain('linked to card TASK-1');
    expect(stub.messages.some((m) => m.text.includes('Created card TASK-1'))).toBe(true);

    // 판단 호출은 보드 내부 세션으로 표시된다.
    const calls = await Promise.all(
      (await fs.readdir(state)).filter((f) => f.startsWith('call-')).map(async (f) => JSON.parse(await fs.readFile(path.join(state, f), 'utf8'))),
    );
    expect(calls[0].env.internal).toBe('1');
  });

  it('adds the request to an existing card and notifies the session', async () => {
    const card = await newCard({}, '# Plan\n\n## 체크리스트\n\n- [x] 로그인 화면\n');
    await classify({ cardId: card.id, title: 'x', intent: '소셜 로그인 추가', spec: ['구글 로그인'], plan: ['OAuth 설정'] });
    for (const input of session('S2', '로그인에 구글도 붙여줘')) await hook(input);
    await auto.processInbox();

    expect(board.allCards()).toHaveLength(1);
    expect(await repo.readTaskDoc(card.id, 'plan')).toBe('# Plan\n\n## 체크리스트\n\n- [x] 로그인 화면\n- [ ] OAuth 설정\n');
    expect(await repo.readTaskDoc(card.id, 'spec')).toContain('- 구글 로그인');
    expect(await repo.readTaskDoc(card.id, 'intent')).toContain('소셜 로그인 추가');
    expect((await auto.runs(card.id)).sessions.implementer).toContain('S2');
    expect(await outbox('S2')).toContain('1 checklist item(s) added');
  });

  it('follows an explicit card ID without a classifier, and ignores the board\'s own sessions', async () => {
    const plain = new RunService(board, store, '', () => ({}), { autoCreate: () => true, matcherTool: () => 'none' });
    await plain.init();
    const card = await newCard({});
    await hook({ hook_event_name: 'UserPromptSubmit', session_id: 'IN', cwd: repo.root, prompt: 'x' }, { internal: true });
    for (const input of session('S3', `${card.id} 이어서 진행`)) await hook(input);
    await plain.processInbox();
    expect(board.allCards()).toHaveLength(1);
    expect((await plain.runs(card.id)).sessions.implementer).toContain('S3');
    expect(await repo.readTaskDoc(card.id, 'intent')).toContain(`> ${card.id} 이어서 진행`);
    plain.dispose();
  });

  it('does not take over a running implementer, but still updates the documents', async () => {
    await fs.writeFile(path.join(state, 'mode'), 'hang');
    const card = await newCard({ implementer: 'claude' });
    await auto.startRun(card.id, 'implementer', { resume: false });
    await waitFor(async () => (await runsOf(card.id)).find((r) => r.lastSeq.stream !== undefined));
    await fs.rm(path.join(state, 'mode'));
    await classify({ cardId: card.id, title: 'x', intent: '추가', spec: [], plan: ['새 항목'] });
    for (const input of session('S4', '이것도 해줘')) await hook(input);
    await auto.processInbox();

    expect(await repo.readTaskDoc(card.id, 'plan')).toContain('- [ ] 새 항목');
    expect((await runsOf(card.id)).length).toBe(1);
    expect(auto.unlinkedSessions().map((u) => u.sessionId)).toContain('S4');
    expect(await outbox('S4')).toContain(card.id);
    await auto.stopAll(board.getCard(card.id)!);
  });

  it('does not auto-link sessions of a tool that is turned off (ST-9)', async () => {
    board.enabled = ['codex'];
    for (const input of session('S6', '새 작업')) await hook(input);
    await auto.processInbox();
    expect(board.allCards()).toHaveLength(0);
    expect(auto.unlinkedSessions().map((u) => u.sessionId)).toEqual(['S6']);
  });

  it('leaves sessions outside the repository unlinked', async () => {
    for (const input of session('S5', '아무거나', '/somewhere/else')) await hook(input);
    await auto.processInbox();
    expect(board.allCards()).toHaveLength(0);
    expect(auto.unlinkedSessions().map((u) => u.sessionId)).toEqual(['S5']);
  });
});
