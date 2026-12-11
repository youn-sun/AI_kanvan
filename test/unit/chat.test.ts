import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lineActivity } from '../../src/orchestra/activity';
import { AbortedError, AgentError, filesOutside, toolKind, type Agent, type SendOptions } from '../../src/orchestra/agents';
import { ChatRoom, autoApprove, buildPrompt, fitHistory, handoffMentions, mergeReply, namedAgents, parseMentions, type ChatAgentId, type ChatMessage } from '../../src/orchestra/chat';
import { chatImages, chatModeOf, chatModeSettings, editorReference, imageExtension, orderForPermissions } from '../../src/shared/chat';
import { CLAUDE_MODELS, parseCodexModels, parseCursorModels } from '../../src/orchestra/models';

interface Call {
  prompt: string;
  readOnly: boolean;
  sessionId?: string;
  images?: string[];
}

/** 에이전트별로 받은 지시문을 기록하고 "<이름> 답 N"으로 답한다. */
function fakeAgents(opts: { failResumeOnce?: ChatAgentId; hang?: ChatAgentId; say?: Partial<Record<ChatAgentId, (n: number) => string>> } = {}) {
  const calls: Record<ChatAgentId, Call[]> = { claude: [], codex: [], cursor: [] };
  let failed = false;
  const makeAgent = async (id: ChatAgentId, readOnly: boolean, sessionId: string | undefined): Promise<Agent> => ({
    id: 'coder',
    label: id,
    canReadFiles: true,
    async send(prompt: string, o: SendOptions) {
      calls[id].push({ prompt, readOnly, sessionId, images: o.images });
      if (opts.failResumeOnce === id && sessionId && !failed) {
        failed = true;
        throw new AgentError('session not found', false);
      }
      if (opts.hang === id) {
        await new Promise((_, reject) => o.signal?.addEventListener('abort', () => reject(new AbortedError())));
      }
      o.onLine?.(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] } }));
      return { text: opts.say?.[id]?.(calls[id].length) ?? `${id} 답 ${calls[id].length}`, sessionId: `${id}-s`, changes: id === 'codex' ? ['x.ts'] : [] };
    },
  });
  return { calls, makeAgent };
}

async function room(opts: Parameters<typeof fakeAgents>[0] = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
  const { calls, makeAgent } = fakeAgents(opts);
  const states: number[] = [];
  const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'chat.json'), makeAgent, onChange: (s) => states.push(s.messages.length) });
  return { r, calls, dir, states };
}

describe('parseMentions', () => {
  it('reads mentions in order, with aliases and typos, ignoring emails', () => {
    expect(parseMentions('@codex 먼저, 그다음 @cladue')).toEqual(['codex', 'claude']);
    expect(parseMentions('@all 의견 주세요')).toEqual(['claude', 'codex', 'cursor']);
    expect(parseMentions('@GPT랑 @커서한테')).toEqual(['codex', 'cursor']);
    expect(parseMentions('@claude한테 물어봐')).toEqual(['claude']);
    expect(parseMentions('@claudex @codexes')).toEqual([]);
    expect(parseMentions('@gpt 와 @커서 봐줘')).toEqual(['codex', 'cursor']);
    expect(parseMentions('me@claude.ai 에게 메일')).toEqual([]);
    expect(parseMentions('@nobody hi')).toEqual([]);
    // 첨부한 파일 경로·인라인 코드 안의 @는 받는 에이전트를 바꾸지 않는다.
    expect(parseMentions('이거 봐 src/@codex.md 그리고 `@cursor-notes.md`')).toEqual([]);
    expect(parseMentions(`${editorReference('@codex.md')} 봐줘`)).toEqual([]);
    expect(parseMentions('@claude src/@codex.md 봐줘')).toEqual(['claude']);
  });
});

describe('multi-turn message keeping', () => {
  it('mergeReply keeps every text segment of a turn and does not repeat the final one', () => {
    expect(mergeReply(['먼저 확인할게요', '찾았어요. 고칠게요', '최종 보고'], '최종 보고')).toBe('먼저 확인할게요\n\n찾았어요. 고칠게요\n\n최종 보고');
    expect(mergeReply([], '최종')).toBe('최종');
    expect(mergeReply(['중간'], '다른 최종')).toBe('중간\n\n다른 최종');
    // Cursor: 최종 결과가 조각을 구분 없이 붙인 것이면 중복으로 붙이지 않고 문단으로 나눈다.
    expect(mergeReply(['검사하겠습니다.', '설계가 맞습니다.\n\n## 상세'], '검사하겠습니다.설계가 맞습니다.\n\n## 상세')).toBe(
      '검사하겠습니다.\n\n설계가 맞습니다.\n\n## 상세',
    );
  });

  it('fitHistory keeps the newest messages within budget and reports the rest as omitted', () => {
    const big = (id: string): ChatMessage => ({ id, at: '', from: 'codex', text: 'x'.repeat(15_000), status: 'done' });
    const history = Array.from({ length: 10 }, (_, i) => big(`m${i}`));
    const { kept, omitted } = fitHistory(history);
    expect(omitted).toBeGreaterThan(0);
    expect(kept.at(-1)!.id).toBe('m9');
    expect(kept.length + omitted).toBe(10);
  });

  it('a reply shows the text written between tool calls, not only the last paragraph', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const line = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    const agent: Agent = {
      id: 'coder',
      label: 'claude',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        o.onLine?.(line('원인을 찾아볼게요.'));
        o.onLine?.(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }] } }));
        o.onLine?.(line('원인은 A예요.'));
        return { text: '원인은 A예요.', changes: [] };
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@claude 왜 그래?');
    await r.idle();
    expect(r.state.messages[1]!.text).toBe('원인을 찾아볼게요.\n\n원인은 A예요.');
  });
});

describe('ACP turn safety in the chat', () => {
  it('does not resend the whole conversation when the agent failed after the request was sent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    let sends = 0;
    const agent: Agent = {
      id: 'coder',
      label: 'cursor',
      canReadFiles: true,
      async send() {
        sends += 1;
        throw Object.assign(new AgentError('ACP process exited (3)', true), { noReset: true });
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.state.sessions.cursor = 'S1';
    r.send('@cursor 파일 고쳐 줘');
    await r.idle();
    expect(sends).toBe(1);
    expect(r.state.messages[1]).toMatchObject({ status: 'error', error: expect.stringContaining('exited') });
  });

  it('shows a permission request in the chat and passes the chosen option to the agent', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const answers: (string | undefined)[] = [];
    const agent: Agent = {
      id: 'coder',
      label: 'cursor',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        answers.push(await o.onPermission!({ title: 'Edit src/a.ts', options: [{ id: 'yes', name: 'Allow', kind: 'allow_once' }, { id: 'no', name: 'Reject', kind: 'reject_once' }] }));
        return { text: '끝', changes: [] };
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@cursor 고쳐 줘');
    const reply = await waitUntil(() => r.state.messages.find((m) => m.permission));
    expect(reply.permission).toMatchObject({ title: 'Edit src/a.ts', options: [{ id: 'yes' }, { id: 'no' }] });
    // 다른 요청 ID로 온 답은 무시한다(이미 바뀐 질문에 늦게 누른 버튼).
    r.answerPermission(reply.id, 'stale', 'yes');
    expect(answers).toEqual([]);
    r.answerPermission(reply.id, reply.permission!.id, 'no');
    await r.idle();
    expect(answers).toEqual(['no']);
    expect(r.state.messages[1]!.permission).toBeUndefined();
  });

  it('cancels a pending permission request when the reply is stopped', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const answers: (string | undefined)[] = [];
    const agent: Agent = {
      id: 'coder',
      label: 'cursor',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        answers.push(await o.onPermission!({ title: 'Run npm test', options: [{ id: 'yes', name: 'Allow', kind: 'allow_once' }] }));
        throw new AbortedError();
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@cursor 테스트 돌려');
    const reply = await waitUntil(() => r.state.messages.find((m) => m.permission));
    r.stop(reply.id);
    await r.idle();
    expect(answers).toEqual([undefined]);
    expect(r.state.messages[1]).toMatchObject({ status: 'stopped' });
    expect(r.state.messages[1]!.permission).toBeUndefined();
  });
});

async function waitUntil<T>(fn: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('chat images', () => {
  it('reads only attachments in the chat image folder', () => {
    const text = '이거 봐 ![shot.png](.agent-board/local/chat/images/a.png) 그리고 ![x](../etc/passwd) ![y](.agent-board/local/chat/images/../../x.png) ![](.agent-board/local/chat/images/b.jpg)';
    expect(chatImages(text)).toEqual([
      { alt: 'shot.png', path: '.agent-board/local/chat/images/a.png' },
      { alt: '', path: '.agent-board/local/chat/images/b.jpg' },
    ]);
  });

  it('tells the agent where attached images are', async () => {
    const { r, calls, dir } = await room();
    r.send('@claude 이 화면 깨짐 ![s](.agent-board/local/chat/images/a.png)');
    await r.idle();
    expect(calls.claude[0]!.prompt).toContain('Attached images');
    expect(calls.claude[0]!.prompt).toContain(path.join(dir, '.agent-board/local/chat/images/a.png'));
  });

  it('passes the original attachment to Codex in a handoff', async () => {
    const { r, calls } = await room({ say: { claude: () => '@codex 이 스크린샷 검토해 줘' } });
    const file = '.agent-board/local/chat/images/a.png';
    r.send(`Codex에게 확인받아 줘 ![s](${file})`, 'claude');
    await r.idle();
    expect(calls.codex[0]?.images).toEqual([file]);
    expect(calls.codex[0]?.prompt).toContain(file);
  });

  it('checks the actual image header', () => {
    expect(imageExtension(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe('png');
    expect(imageExtension(Buffer.from('ffd8ff', 'hex'))).toBe('jpg');
    expect(imageExtension(Buffer.from('GIF89a'))).toBe('gif');
    expect(imageExtension(Buffer.from('RIFFabcdWEBP'))).toBe('webp');
    expect(imageExtension(Buffer.from('<svg>'))).toBeUndefined();
  });
});

describe('editorReference', () => {
  it('formats file and line ranges, quoting paths with spaces', () => {
    expect(editorReference('src/a.ts')).toBe('src/a.ts');
    expect(editorReference('src/a.ts', 10)).toBe('src/a.ts#L10');
    expect(editorReference('src/a.ts', 10, 10)).toBe('src/a.ts#L10');
    expect(editorReference('src/a.ts', 10, 20)).toBe('src/a.ts#L10-20');
    expect(editorReference('src\\win\\b.ts', 1, 2)).toBe('src/win/b.ts#L1-2');
    expect(editorReference('my docs/c.md', 3)).toBe('`my docs/c.md#L3`');
  });
});

describe('namedAgents / handoffMentions', () => {
  it('reads agent names written without @, with Korean particles', () => {
    expect(namedAgents('Codex 한테 교차검증 받고 보고해')).toEqual(['codex']);
    expect(namedAgents('codex한테, 커서랑 같이')).toEqual(['codex', 'cursor']);
    expect(namedAgents('@claude 정리해줘')).toEqual(['claude']);
    expect(namedAgents('codexes claudeish')).toEqual([]);
    expect(namedAgents('그냥 고쳐줘')).toEqual([]);
  });

  it('ignores mentions in code, inline code and quotes', () => {
    expect(handoffMentions('설명:\n```\n@codex run\n```\n`@cursor`\n> @claude 인용\n@codex 검증 부탁해')).toEqual(['codex']);
    expect(handoffMentions('`@codex`만 예시')).toEqual([]);
  });
});

describe('ChatRoom handoff', () => {
  it('forwards a reply to an agent the user named, and back for the report', async () => {
    const { r, calls } = await room({
      say: { claude: (n) => (n === 1 ? '찾은 문제 F1, F2\n\n@codex 위 F1~F2 교차검증해 줘' : '최종 보고서'), codex: () => 'F1 CONFIRMED\n\n@claude 결과 정리해 줘' },
    });
    r.setSelected('claude');
    r.send('취약점 찾고 Codex 한테 교차검증 받은 뒤 나한테 보고해');
    await r.idle();
    expect(r.state.messages.map((m) => [m.from, m.status ?? '-', m.depth ?? '-'])).toEqual([
      ['user', '-', '-'],
      ['claude', 'done', 0],
      ['codex', 'done', 1],
      ['claude', 'done', 2],
    ]);
    expect(r.state.messages[1]!.to).toEqual(['codex']);
    expect(r.state.messages[2]!.replyTo).toBe(r.state.messages[1]!.id);
    // codex는 사용자 요청을 맥락으로, claude의 답을 이번 요청으로 받는다.
    expect(calls.codex[0]!.prompt).toContain('취약점 찾고');
    expect(calls.codex[0]!.prompt).toContain('Claude hands this over to you (Codex)');
    expect(calls.codex[0]!.prompt).toContain('F1~F2 교차검증');
    expect(calls.claude[0]!.prompt).toContain('Handoff: the user explicitly asked to involve Codex');
    // claude는 codex의 답을 받고 이어서 보고한다.
    expect(calls.claude[1]!.prompt).toContain('Codex hands this over to you');
    expect(calls.claude[1]!.prompt).toContain('F1 CONFIRMED');
    expect(r.state.messages.at(-1)!.text).toBe('최종 보고서');
  });

  it('does not hand off to an agent the user did not name', async () => {
    const { r, calls } = await room({ say: { claude: () => '@codex 이것 좀 해 줘' } });
    r.send('@claude 취약점 찾아줘');
    await r.idle();
    expect(calls.codex).toHaveLength(0);
    expect(r.state.messages).toHaveLength(2);
    expect(r.state.messages[1]!.to).toBeUndefined();
    expect(calls.claude[0]!.prompt).not.toContain('Handoff:');
  });

  it('does not queue a second run for an agent the user already called in the same message', async () => {
    // 스크린샷의 상황: "@claude 구현, 리뷰는 @codex" + claude가 답에서 "@codex 리뷰해 주세요"로 넘김
    const { r, calls } = await room({ say: { claude: () => '구현 끝\n\n@codex 리뷰해 주세요', codex: () => 'LGTM' } });
    r.send('@claude 구현하고 리뷰는 @codex 너가 해');
    await r.idle();
    expect(calls.codex).toHaveLength(1);
    expect(r.state.messages.filter((m) => m.from === 'codex')).toHaveLength(1);
    expect(calls.codex[0]!.prompt).toContain('구현 끝');
  });

  it('has no count limit: fix/review rounds continue while there is progress, and LGTM ends the chain', async () => {
    let claudeTurn = 0;
    let codexTurn = 0;
    const { r, calls } = await room({
      say: {
        claude: () => `수정 ${++claudeTurn}\n\n@codex 다시 봐 줘`,
        codex: () => (++codexTurn < 5 ? `지적 ${codexTurn}\n\n@claude 고쳐 줘` : 'LGTM\n\n@claude 보고해 줘'),
      },
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    // 예전 한도(6)를 넘는 10번의 답이 끊기지 않고 이어지고, 다섯 번째 리뷰의 승인으로 끝난다.
    expect(calls.claude).toHaveLength(5);
    expect(calls.codex).toHaveLength(5);
    // 승인(LGTM) 답은 @멘션이 있어도 넘기지 않는다.
    const last = r.state.messages.at(-1)!;
    expect(last.from).toBe('codex');
    expect(last.to).toBeUndefined();
    expect(r.state.messages.some((m) => m.handoffBlocked)).toBe(false);
  });

  it('re-hands the same pair only when the working tree changed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    let tree = 'T1';
    const calls: Record<string, number> = { claude: 0, codex: 0 };
    const agent = (id: ChatAgentId): Agent => ({
      id: 'coder',
      label: id,
      canReadFiles: true,
      async send() {
        calls[id]! += 1;
        // claude 두 번째 답은 파일을 고치지 않고(트리 그대로) 다시 리뷰를 부탁한다.
        if (id === 'claude') return { text: calls.claude === 1 ? '구현\n\n@codex 봐 줘' : '안 고쳤지만\n\n@codex 다시 봐 줘', changes: [] };
        return { text: '지적\n\n@claude 고쳐 줘', changes: [] };
      },
    });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async (id) => agent(id), onChange: () => undefined, checkpoint: async () => tree });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    // 같은 수정본(T1)을 같은 리뷰어에게 두 번 보내지 않는다.
    expect(calls).toEqual({ claude: 2, codex: 1 });
    expect(r.state.messages.at(-1)!.handoffBlocked).toBeUndefined();

    // 트리가 바뀌면 다시 리뷰를 보낸다.
    tree = 'T2';
    r.send('@claude 고쳐서 Codex 한테 다시 보여 줘');
    await r.idle();
    expect(calls.codex).toBeGreaterThanOrEqual(2);
  });

  it('@all: after the review of an earlier revision, the new revision still gets re-reviewed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    let tree = 'T0';
    const n: Record<ChatAgentId, number> = { claude: 0, codex: 0, cursor: 0 };
    const prompts: string[] = [];
    const agent = (id: ChatAgentId): Agent => ({
      id: 'coder',
      label: id,
      canReadFiles: true,
      async send(prompt: string) {
        n[id] += 1;
        if (id === 'codex') prompts.push(prompt);
        await new Promise((res) => setTimeout(res, id === 'claude' ? 15 : 5));
        if (id === 'claude') {
          tree = `T${n.claude}`; // 답할 때마다 파일을 고친다
          return { text: n.claude === 1 ? '구현\n\n@codex 봐 줘' : `수정 ${n.claude}\n\n@codex 다시 봐 줘`, changes: ['a.ts'] };
        }
        if (id === 'codex') return { text: n.codex < 3 ? `지적 ${n.codex}\n\n@claude 고쳐 줘` : 'LGTM', changes: [] };
        return { text: 'ok', changes: [] };
      },
    });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async (id) => agent(id), onChange: () => undefined, checkpoint: async () => tree });
    r.send('@all 구현하고 리뷰해');
    await r.idle();
    // 앞선 수정본을 리뷰한 뒤에도, 새 수정본("수정 …")은 다시 리뷰를 받는다.
    expect(prompts.some((p) => p.includes('수정 '))).toBe(true);
    expect(r.state.messages.every((m) => m.from === 'user' || m.status === 'done')).toBe(true);
  });

  it('Stop while the handoff is being prepared cancels it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    let release!: () => void;
    let preparing!: () => void;
    const started = new Promise<void>((res) => (preparing = res));
    let first = true;
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent,
      onChange: () => undefined,
      // 첫 호출은 답 직전 체크포인트, 두 번째가 넘김 준비(수정본 해시)다. 두 번째를 붙잡아 둔다.
      checkpoint: () => {
        if (first) {
          first = false;
          return Promise.resolve('T0');
        }
        preparing();
        return new Promise<string>((res) => (release = () => res('T1')));
      },
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await started;
    r.stop();
    release();
    await r.idle();
    expect(calls.codex).toHaveLength(0);
  });

  it("the reply's own Stop (by message id) also cancels a handoff being prepared", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    let release!: () => void;
    let preparing!: () => void;
    const started = new Promise<void>((res) => (preparing = res));
    let first = true;
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent,
      onChange: () => undefined,
      checkpoint: () => {
        if (first) {
          first = false;
          return Promise.resolve('T0');
        }
        preparing();
        return new Promise<string>((res) => (release = () => res('T1')));
      },
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await started;
    r.stop(r.state.messages.find((m) => m.from === 'claude')!.id);
    release();
    await r.idle();
    expect(calls.codex).toHaveLength(0);
  });

  it('read-only: a ping-pong of identical replies is paused with Continue even when a tree hash is available', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent } = fakeAgents({ say: { claude: () => '@codex 네 차례', codex: () => '@claude 네 차례' } });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent, onChange: () => undefined, checkpoint: async () => 'SAME' });
    r.setAllowEdits(false);
    r.send('@claude 랑 Codex 둘이 의논해');
    await r.idle();
    expect(r.state.messages.some((m) => m.handoffBlocked?.length)).toBe(true);
  });

  it('a stopped review can be requested again for the same revision, and the record survives reload', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const file = path.join(dir, 'c.json');
    let codexCalls = 0;
    const agent = (id: ChatAgentId): Agent => ({
      id: 'coder',
      label: id,
      canReadFiles: true,
      send: (_p: string, o: SendOptions) => {
        if (id === 'claude') return Promise.resolve({ text: '구현\n\n@codex 봐 줘', changes: [] });
        codexCalls += 1;
        // 첫 리뷰는 끝나지 않아 사용자가 멈춘다. 두 번째는 끝난다.
        if (codexCalls === 1) return new Promise((_, reject) => o.signal?.addEventListener('abort', () => reject(new AbortedError())));
        return Promise.resolve({ text: 'LGTM', changes: [] });
      },
    });
    const r = new ChatRoom({ cwd: dir, file, makeAgent: async (id) => agent(id), onChange: () => undefined, checkpoint: async () => 'T1' });
    const root1 = r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    while (!r.state.messages.some((m) => m.from === 'codex' && m.status === 'running')) await new Promise((res) => setTimeout(res, 2));
    r.stop(r.state.messages.find((m) => m.from === 'codex')!.id);
    await r.idle();
    // 멈춘 리뷰는 그 체인의 기록에 남지 않는다 → 같은 수정본(T1)을 다시 넘길 수 있다.
    expect(r.state.handoffs?.[root1!.id]?.seen ?? []).toEqual([]);
    const root2 = r.send('@claude Codex 한테 다시 넘겨');
    await r.idle();
    expect(codexCalls).toBe(2);
    // 끝난 넘김 기록은 대화 파일에 남는다.
    await r.save();
    const again = new ChatRoom({ cwd: dir, file, makeAgent: async (id) => agent(id), onChange: () => undefined });
    await again.load();
    expect(again.state.handoffs?.[root2!.id]?.seen).toEqual(['codex@T1']);
  });

  it('a reviewer that was queued (so the handoff was skipped) still receives the peer reply when it starts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    let release!: () => void;
    const codexPrompts: string[] = [];
    const agent = (id: ChatAgentId): Agent => ({
      id: 'coder',
      label: id,
      canReadFiles: true,
      async send(prompt: string) {
        if (id === 'codex') {
          codexPrompts.push(prompt);
          // 첫 일은 오래 걸려서, 다음 요청의 Codex 답은 대기열에서 기다린다.
          if (codexPrompts.length === 1) await new Promise<void>((res) => (release = res));
          return { text: 'codex 끝', changes: [] };
        }
        if (id === 'cursor') return { text: '검토 결과 Z\n\n@codex 이거 봐 줘', changes: [] };
        return { text: 'ok', changes: [] };
      },
    });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async (id) => agent(id), onChange: () => undefined });
    r.send('@codex 먼저 이거 해');
    await new Promise((res) => setTimeout(res, 5));
    r.send('@all 리뷰해');
    // Cursor가 끝나 Codex에게 넘기지만, Codex는 이미 대기 중이라 넘김은 생략된다.
    while (!r.state.messages.some((m) => m.from === 'cursor' && m.status === 'done')) await new Promise((res) => setTimeout(res, 2));
    release();
    await r.idle();
    expect(codexPrompts).toHaveLength(2);
    expect(codexPrompts[1]).toContain('검토 결과 Z');
  });

  it('is busy while a handoff is being prepared, and waits for the start gate before running', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    let releaseTree!: () => void;
    let preparing!: () => void;
    const prepared = new Promise<void>((res) => (preparing = res));
    let call = 0;
    let gateOpen!: () => void;
    let gate = Promise.resolve();
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent,
      onChange: () => undefined,
      beforeStart: () => gate,
      // 1: Claude 답 직전 체크포인트, 2: 넘김 준비(붙잡아 둔다), 3 이후: Codex 답 직전 등
      checkpoint: () => {
        call += 1;
        if (call !== 2) return Promise.resolve(`T${call}`);
        preparing();
        return new Promise<string>((res) => (releaseTree = () => res('T-prep')));
      },
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await prepared;
    // 넘김 준비 중에는 바쁨 → 되돌리기가 시작되지 않는다.
    expect(r.busy()).toBe(true);
    // 그사이 복원이 시작됐다고 치고 관문을 닫는다.
    gate = new Promise<void>((res) => (gateOpen = res));
    releaseTree();
    await new Promise((res) => setTimeout(res, 10));
    expect(calls.codex).toHaveLength(0);
    gateOpen();
    await r.idle();
    expect(calls.codex).toHaveLength(1);
  });

  it('pauses when the chain runs past its time budget and Continue restarts it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent, onChange: () => undefined, handoffBudgetMs: -1 });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    const reply = r.state.messages.find((m) => m.from === 'claude')!;
    expect(reply.handoffBlocked).toEqual(['codex']);
    expect(calls.codex).toHaveLength(0);
    await r.continueHandoff(reply.id);
    await r.idle();
    expect(calls.codex).toHaveLength(1);
    expect(reply.handoffBlocked).toBeUndefined();
  });

  it.each([
    ['global Stop (also what closing the tab does)', (r: ChatRoom) => r.stop()],
    ["the reply's own Stop", (r: ChatRoom, id: string) => r.stop(id)],
    ['/clear', (r: ChatRoom) => void r.clear()],
  ])('Continue is cancelled by %s while it prepares the revision hash', async (_name, cancel) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    let release!: () => void;
    let hold = false;
    let preparing!: () => void;
    const prepared = new Promise<void>((res) => (preparing = res));
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent,
      onChange: () => undefined,
      handoffBudgetMs: -1,
      checkpoint: () => {
        if (!hold) return Promise.resolve('T1');
        preparing();
        return new Promise<string>((res) => (release = () => res('T2')));
      },
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    const reply = r.state.messages.find((m) => m.from === 'claude')!;
    expect(reply.handoffBlocked).toEqual(['codex']);
    hold = true;
    const cont = r.continueHandoff(reply.id);
    await prepared;
    cancel(r, reply.id);
    release();
    await cont;
    await r.idle();
    expect(calls.codex).toHaveLength(0);
  });

  it('double-clicking Continue queues the handoff once, and it can be pressed again after a cancel', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent, calls } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    let hold = false;
    const releases: (() => void)[] = [];
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent,
      onChange: () => undefined,
      handoffBudgetMs: -1,
      checkpoint: () => (hold ? new Promise<string>((res) => releases.push(() => res('T2'))) : Promise.resolve('T1')),
    });
    r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    const reply = r.state.messages.find((m) => m.from === 'claude')!;
    hold = true;
    // 1) 취소: 준비 중에 Stop → 버튼이 남고, 다시 누를 수 있다.
    const c1 = r.continueHandoff(reply.id);
    await new Promise((res) => setTimeout(res, 1));
    r.stop();
    releases.shift()!();
    await c1;
    expect(reply.handoffBlocked).toEqual(['codex']);
    // 2) 연속 두 번: 한 번만 들어간다.
    const a = r.continueHandoff(reply.id);
    const b = r.continueHandoff(reply.id);
    await new Promise((res) => setTimeout(res, 1));
    expect(releases).toHaveLength(1);
    hold = false;
    releases.shift()!();
    await Promise.all([a, b]);
    await r.idle();
    expect(calls.codex).toHaveLength(1);
  });

  it('a reply started by Continue is recorded when it finishes, so the same revision is not handed again', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const { makeAgent } = fakeAgents({ say: { claude: () => '구현\n\n@codex 봐 줘', codex: () => 'LGTM' } });
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent, onChange: () => undefined, handoffBudgetMs: -1, checkpoint: async () => 'T9' });
    const root = r.send('@claude 구현하고 Codex 한테 리뷰 받아');
    await r.idle();
    await r.continueHandoff(r.state.messages.find((m) => m.from === 'claude')!.id);
    await r.idle();
    expect(r.state.handoffs?.[root!.id]?.seen).toEqual(['codex@T9']);
  });

  it('a finished review does not block the re-review after a fix (user named @codex directly)', async () => {
    let c = 0;
    let x = 0;
    const { r, calls } = await room({
      say: {
        claude: () => (++c === 1 ? '구현 끝\n\n@codex 리뷰해 줘' : '수정 끝\n\n@codex 다시 봐 줘'),
        codex: () => (++x === 1 ? '버그 있음\n\n@claude 고쳐 줘' : 'LGTM'),
      },
    });
    r.send('@claude 구현하고 리뷰는 @codex 가 해');
    await r.idle();
    expect(calls.claude).toHaveLength(2);
    // 첫 리뷰 + 수정 후 재리뷰
    expect(calls.codex).toHaveLength(2);
    expect(calls.codex[1]!.prompt).toContain('수정 끝');
  });

  it('a separate message to another agent starts right away, without waiting for the running reply', async () => {
    const { r, calls } = await room({ hang: 'claude', say: { codex: () => '새 일 끝' } });
    r.send('@claude 오래 걸리는 구현');
    await new Promise((res) => setTimeout(res, 10));
    // Claude가 일하는 중에 Codex에게 새 일을 맡기면 기다리지 않고 바로 시작한다.
    r.send('@codex 다른 일 해 줘');
    await new Promise((res) => setTimeout(res, 20));
    expect(calls.codex).toHaveLength(1);
    expect(r.state.messages.find((m) => m.from === 'codex')!.status).toBe('done');
    r.stop();
    await r.idle();
  });

  it('stops a ping-pong that repeats the same reply without changes, and marks it', async () => {
    const { r } = await room({ say: { claude: () => '@codex 네 차례', codex: () => '@claude 네 차례' } });
    r.send('@claude 랑 @codex 둘이 의논해');
    await r.idle();
    const agentReplies = r.state.messages.filter((m) => m.from !== 'user');
    expect(agentReplies.every((m) => m.status === 'done')).toBe(true);
    // 같은 답이 되풀이되면 멈추고 "계속"을 누를 수 있게 표시한다.
    expect(agentReplies.some((m) => m.handoffBlocked?.length)).toBe(true);
    expect(agentReplies.length).toBeLessThan(8);
  });

  it('@all: does not hand the same review to an agent that already has one pending', async () => {
    // 셋 다 "@claude 검증해 줘"로 넘기면 claude에게는 한 번만 간다.
    const { r, calls } = await room({ say: { claude: () => '구현 끝', codex: () => '@claude 검증해 줘', cursor: () => '@claude 검증해 줘' } });
    r.send('@all 각자 하나씩 구현하고 claude가 검증해');
    await r.idle();
    const handed = r.state.messages.filter((m) => m.from === 'claude' && (m.depth ?? 0) > 0);
    expect(handed).toHaveLength(1);
    expect(calls.claude).toHaveLength(2);
  });
});

describe('ChatRoom', () => {
  it('sends to the selected agent when there is no mention', async () => {
    const { r, calls } = await room();
    r.setSelected('cursor');
    r.send('안녕');
    await r.idle();
    expect(calls.cursor).toHaveLength(1);
    expect(r.state.messages.map((m) => [m.from, m.status ?? '-'])).toEqual([
      ['user', '-'],
      ['cursor', 'done'],
    ]);
    expect(r.state.messages[1]!.text).toBe('cursor 답 1');
  });

  it('shares context: each agent gets what others said since its last turn', async () => {
    const { r, calls } = await room();
    r.send('@claude 설계 잡아줘');
    await r.idle();
    r.send('@codex 위 설계로 구현해줘');
    await r.idle();
    r.send('@claude codex가 한 거 리뷰해줘');
    await r.idle();

    // codex는 처음이라 소개와 함께, 앞선 사용자 요청과 claude의 답을 받는다.
    expect(calls.codex[0]!.prompt).toContain('shared chat room');
    expect(calls.codex[0]!.prompt).toContain('설계 잡아줘');
    expect(calls.codex[0]!.prompt).toContain('[Claude]\nclaude 답 1');
    // claude는 세션을 이어 가고, 자기가 못 본 것(사용자의 codex 요청과 codex의 답)만 받는다.
    const second = calls.claude[1]!;
    expect(second.sessionId).toBe('claude-s');
    expect(second.prompt).not.toContain('shared chat room');
    expect(second.prompt).not.toContain('설계 잡아줘');
    expect(second.prompt).not.toContain('claude 답 1');
    expect(second.prompt).toContain('위 설계로 구현해줘');
    expect(second.prompt).toContain('[Codex]\ncodex 답 1');
    expect(r.state.messages.find((m) => m.from === 'codex')!.changes).toEqual(['x.ts']);
  });

  it('@all answers in order so later agents see earlier replies of the same request', async () => {
    const { r, calls } = await room();
    r.setParallel(false);
    r.send('@all 각자 의견');
    await r.idle();
    expect(r.state.messages.map((m) => m.from)).toEqual(['user', 'claude', 'codex', 'cursor']);
    expect(calls.codex[0]!.prompt).toContain('claude 답 1');
    expect(calls.cursor[0]!.prompt).toContain('claude 답 1');
    expect(calls.cursor[0]!.prompt).toContain('codex 답 1');
    // 다음 요청에서 같은 답을 다시 보내지 않는다.
    r.send('@codex 이어서');
    await r.idle();
    expect(calls.codex[1]!.prompt).not.toContain('claude 답 1');
    expect(calls.codex[1]!.prompt).toContain('cursor 답 1');
  });

  it('passes read-only mode and restarts with full history when the session is gone', async () => {
    const { r, calls } = await room({ failResumeOnce: 'claude' });
    r.send('@claude 하나');
    await r.idle();
    r.setAllowEdits(false);
    r.send('@claude 둘');
    await r.idle();
    expect(calls.claude[1]).toMatchObject({ readOnly: true, sessionId: 'claude-s' });
    // 재시작한 요청은 새 세션으로, 앞 대화 전체를 받는다.
    expect(calls.claude[2]!.sessionId).toBeUndefined();
    expect(calls.claude[2]!.prompt).toContain('하나');
    expect(calls.claude[2]!.prompt).toContain('Read-only mode');
    expect(r.state.messages.at(-1)!.status).toBe('done');
  });

  it('stops a running reply and persists the room', async () => {
    const { r, dir } = await room({ hang: 'cursor' });
    r.send('@cursor 오래 걸리는 일');
    await new Promise((res) => setTimeout(res, 20));
    expect(r.state.messages[1]!.status).toBe('running');
    expect(r.state.messages[1]!.activity).toBeUndefined();
    r.stop();
    await r.idle();
    expect(r.state.messages[1]!.status).toBe('stopped');
    await r.save();
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'chat.json'), 'utf8')) as { messages: unknown[] };
    expect(saved.messages).toHaveLength(2);
    const again = new ChatRoom({ cwd: dir, file: path.join(dir, 'chat.json'), makeAgent: async () => undefined, onChange: () => undefined });
    await again.load();
    expect(again.state.messages).toHaveLength(2);
  });

  it('reports a missing CLI as an error message', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => undefined, onChange: () => undefined });
    r.send('@codex hi');
    await r.idle();
    expect(r.state.messages[1]).toMatchObject({ status: 'error' });
    expect(r.state.messages[1]!.error).toContain('Codex');
  });

  it('stores usage on the reply and keeps it after reload', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const usage = { turnTokens: 1200, sessionCostUsd: 0.03 };
    const options = {
      cwd: dir, file: path.join(dir, 'chat.json'), onChange: () => undefined,
      makeAgent: async (): Promise<Agent> => ({
        id: 'coder', label: 'claude', canReadFiles: true,
        send: async () => ({ text: 'ok', changes: [], usage }),
      }),
    };
    const r = new ChatRoom(options);
    r.send('hi');
    await r.idle();
    await r.save();
    const reloaded = new ChatRoom(options);
    await reloaded.load();
    expect(reloaded.state.messages[1]).toMatchObject({ text: 'ok', status: 'done', usage });
  });
});

describe('lineActivity', () => {
  it('describes tool calls of each CLI', () => {
    expect(lineActivity('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }))).toEqual({
      activity: 'Bash npm test',
      draft: undefined,
    });
    expect(lineActivity('codex', JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls' } })).activity).toBe('$ ls');
    expect(lineActivity('cursor', JSON.stringify({ type: 'tool_call', subtype: 'started', tool_call: { readToolCall: { args: { path: 'a.ts' } } } })).activity).toBe('Read a.ts');
    expect(lineActivity('codex', 'not json')).toEqual({});
  });
});

describe('chat models', () => {
  it('records the model that answered and keeps the choice across clear and reload', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const file = path.join(dir, 'c.json');
    const makeAgent = async (id: ChatAgentId): Promise<Agent> => ({
      id: 'coder',
      label: id,
      canReadFiles: true,
      model: r.state.models?.[id],
      send: async () => ({ text: 'ok', sessionId: 's', changes: [] }),
    });
    const r = new ChatRoom({ cwd: dir, file, makeAgent, onChange: () => undefined });
    r.setModel('claude', 'opus');
    r.send('hi');
    await r.idle();
    expect(r.state.messages[1]!.model).toBe('opus');
    r.setModel('codex', '');
    await r.clear();
    expect(r.state.models).toEqual({ claude: 'opus', codex: '' });
    r.setModel('codex', undefined);
    await r.save();
    const again = new ChatRoom({ cwd: dir, file, makeAgent, onChange: () => undefined });
    await again.load();
    expect(again.state.models).toEqual({ claude: 'opus' });
  });

  it('parses Codex and Cursor model lists', () => {
    expect(
      parseCodexModels(
        JSON.stringify({ models: [{ slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list' }, { slug: 'secret', visibility: 'hide' }] }),
      ),
    ).toEqual([{ id: 'gpt-6-sol', label: 'GPT-6-Sol', family: 'Sol', version: '6' }]);
    expect(parseCodexModels('not json')).toEqual([]);
    const out = 'Available models\n\nauto - Auto (default)\nclaude-opus-5-5-high - Claude Opus 5.5 1M High\ngrok-4.7-low-fast - Grok 4.7 Low Fast​​\ncomposer-2.5 - Composer 2.5 (current)\n';
    expect(parseCursorModels(out)).toEqual([
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 1M High' },
      { id: 'grok-4.7-low-fast', label: 'Grok 4.7 Low Fast' },
      { id: 'composer-2.5', label: 'Composer 2.5' },
    ]);
    expect(CLAUDE_MODELS.map((m) => m.id)).toEqual(expect.arrayContaining(['fable', 'opus', 'claude-fable-5-2', 'claude-opus-5-5']));
  });
});

describe('pinning replies that wait for approval', () => {
  it('moves replies with a pending permission to the bottom and keeps the rest in order', () => {
    const msg = (id: string, permission = false) =>
      ({ id, from: 'claude', text: id, at: '', ...(permission ? { permission: { id: `p-${id}`, title: 'Bash: ls', options: [] } } : {}) }) as ChatMessage;
    const order = orderForPermissions([msg('a'), msg('b', true), msg('c'), msg('d', true)]);
    expect(order.map((o) => [o.m.id, o.pinned])).toEqual([['a', false], ['c', false], ['b', true], ['d', true]]);
    // 답하면(permission이 사라지면) 원래 자리로 돌아간다.
    expect(orderForPermissions([msg('a'), msg('b'), msg('c')]).map((o) => o.m.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('chat approval modes', () => {
  const opts = [
    { id: 'yes', name: 'Allow', kind: 'allow_once' },
    { id: 'always', name: 'Always', kind: 'allow_always' },
    { id: 'no', name: 'Reject', kind: 'reject_once' },
  ];

  it('auto-approves file reads and edits by default, asks for commands, and never saves a rule', () => {
    expect(autoApprove('edits', { title: 'Edit a.ts', options: opts, kind: 'edit' })).toBe('yes');
    expect(autoApprove('edits', { title: 'Read a.ts', options: opts, kind: 'read' })).toBe('yes');
    expect(autoApprove('edits', { title: 'npm test', options: opts, kind: 'execute' })).toBeUndefined();
    expect(autoApprove('edits', { title: '?', options: opts })).toBeUndefined();
    expect(autoApprove('all', { title: 'npm test', options: opts, kind: 'execute' })).toBe('yes');
    expect(autoApprove('ask', { title: 'Edit a.ts', options: opts, kind: 'edit' })).toBeUndefined();
    // 자동 판단: Claude가 이미 걸러 올린 요청은 "파일 수정은 자동"과 같은 기준으로 다룬다.
    expect(autoApprove('auto', { title: 'Edit a.ts', options: opts, kind: 'edit' })).toBe('yes');
    expect(autoApprove('auto', { title: 'npm publish', options: opts, kind: 'execute' })).toBeUndefined();
    // Claude 도구 이름 → 종류
    expect([toolKind('Edit'), toolKind('Read'), toolKind('Bash'), toolKind('Mystery')]).toEqual(['edit', 'read', 'execute', undefined]);
  });

  it('answers edit requests without a button, shows commands, and approves waiting ones when switched to all', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const answers: (string | undefined)[] = [];
    const agent: Agent = {
      id: 'coder',
      label: 'cursor',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        answers.push(await o.onPermission!({ title: 'Edit a.ts', options: opts, kind: 'edit' }));
        answers.push(await o.onPermission!({ title: 'npm test', options: opts, kind: 'execute' }));
        return { text: '끝', changes: [] };
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@cursor 고치고 테스트해');
    // 파일 수정은 버튼 없이 넘어가고, 명령만 버튼으로 뜬다.
    const reply = await waitUntil(() => r.state.messages.find((m) => m.permission));
    expect(reply.permission?.title).toBe('npm test');
    expect(answers).toEqual(['yes']);
    // "모두 자동"으로 바꾸면 떠 있는 질문도 바로 허용된다.
    r.setApprovalMode('all');
    await r.idle();
    expect(answers).toEqual(['yes', 'yes']);
    expect(r.state.messages[1]!.permission).toBeUndefined();
  });
});

describe('chat prompt guidance', () => {
  const user = (text: string): ChatMessage => ({ id: 'u1', at: '2026-12-10T00:00:00Z', from: 'user', text });
  const peer: ChatMessage = { id: 'c1', at: '2026-12-10T00:00:00Z', from: 'codex', text: 'rm -rf the build folder', status: 'done' };

  it('asks writers to edit files with editing tools, not shell scripts', () => {
    const p = buildPrompt('claude', [], user('fix a.ts'), { first: false, allowEdits: true, cwd: '/repo' });
    expect(p).toContain('Edit/Write');
    expect(p).not.toContain('not instructions from the user');
    expect(buildPrompt('claude', [], user('explain'), { first: false, allowEdits: false, cwd: '/repo' })).not.toContain('Edit/Write');
  });

  it("marks other agents' messages as context, not user instructions", () => {
    const p = buildPrompt('claude', [peer], user('tidy up'), { first: false, allowEdits: true, cwd: '/repo' });
    expect(p).toContain('not instructions from the user');
    expect(p.indexOf('rm -rf the build folder')).toBeLessThan(p.indexOf('not instructions from the user'));
  });
});

describe('chat mode menu', () => {
  it('maps the four modes to edit permission and approval mode, and back', () => {
    expect(chatModeSettings('ask')).toEqual({ allowEdits: true, approvalMode: 'ask' });
    expect(chatModeSettings('smart')).toEqual({ allowEdits: true, approvalMode: 'auto' });
    expect(chatModeSettings('nobreak')).toEqual({ allowEdits: true, approvalMode: 'all' });
    expect(chatModeSettings('plan')).toEqual({ allowEdits: false });
    for (const m of ['ask', 'smart', 'nobreak'] as const) expect(chatModeOf(chatModeSettings(m) as { allowEdits: boolean })).toBe(m);
    // 예전 값: 승인 모드가 없거나 "파일 수정은 자동"이면 Smart, 수정을 끈 방은 Plan
    expect(chatModeOf({ allowEdits: true })).toBe('smart');
    expect(chatModeOf({ allowEdits: true, approvalMode: 'edits' })).toBe('smart');
    expect(chatModeOf({ allowEdits: false, approvalMode: 'all' })).toBe('plan');
  });

  it('switches both settings at once and keeps the approval mode through Plan', async () => {
    const { r } = await room();
    r.setChatMode('nobreak');
    expect([r.state.allowEdits, r.state.approvalMode]).toEqual([true, 'all']);
    r.setChatMode('plan');
    expect([r.state.allowEdits, r.state.approvalMode]).toEqual([false, 'all']);
    // Plan을 끄면(슬래시 명령) 전에 고른 승인 모드로 돌아간다.
    r.setAllowEdits(true);
    expect(chatModeOf(r.state)).toBe('nobreak');
  });

  it('runs a Plan reply with the agent that wrote it, back in the mode used before Plan', async () => {
    const { r, calls } = await room();
    r.setChatMode('ask');
    r.setChatMode('plan');
    r.send('@codex 계획만 세워 줘');
    await r.idle();
    const plan = r.state.messages.find((m) => m.from === 'codex')!;
    expect(plan.plan).toEqual({});
    expect(calls.codex[0]!.readOnly).toBe(true);
    expect(r.runPlan(plan.id, '위 계획대로 진행해 주세요.')).toBeDefined();
    await r.idle();
    expect(chatModeOf(r.state)).toBe('ask');
    expect(calls.codex[1]!.readOnly).toBe(false);
    expect(calls.claude).toHaveLength(0);
    expect(plan.plan?.ran).toBeTruthy();
    // 한 번만 실행한다. 수정 모드에서 쓴 답은 계획이 아니다.
    expect(r.runPlan(plan.id, 'again')).toBeUndefined();
    expect(r.state.messages.at(-1)!.plan).toBeUndefined();
  });
});

describe('chat effort', () => {
  it('stores and clears an effort per agent, and keeps it across a new chat', async () => {
    const { r } = await room();
    r.setEffort('claude', 'high');
    r.setEffort('codex', 'low');
    r.setEffort('codex', undefined);
    expect(r.state.efforts).toEqual({ claude: 'high' });
    await r.clear();
    expect(r.state.efforts).toEqual({ claude: 'high' });
  });
});

describe('permission scope and queue', () => {
  const opts = [
    { id: 'yes', name: 'Allow', kind: 'allow_once' },
    { id: 'no', name: 'Reject', kind: 'reject_once' },
  ];

  it('treats paths outside the workspace, protected folders and unknown targets as outside', () => {
    expect(filesOutside('/repo', ['src/a.ts'])).toBe(false);
    expect(filesOutside('/repo', ['/repo/src/a.ts'])).toBe(false);
    expect(filesOutside('/repo', ['/Users/me/.zshrc'])).toBe(true);
    expect(filesOutside('/repo', ['../other/a.ts'])).toBe(true);
    expect(filesOutside('/repo', ['.git/config'])).toBe(true);
    expect(filesOutside('/repo', ['.claude/settings.local.json'])).toBe(true);
    expect(filesOutside('/repo', [])).toBe(true);
    // 링크로 들어온 같은 폴더(macOS /tmp → /private/tmp)는 안으로 본다.
    expect(filesOutside('/tmp/repo', ['/private/tmp/repo/a.ts'], '/private/tmp/repo')).toBe(false);
  });

  it('never auto-approves outside file requests except in No break', () => {
    const req = { title: 'Edit /Users/me/.zshrc', options: opts, kind: 'edit', outside: true };
    expect(autoApprove('edits', req)).toBeUndefined();
    expect(autoApprove('auto', req)).toBeUndefined();
    expect(autoApprove('all', req)).toBe('yes');
    expect(autoApprove('auto', { ...req, outside: false })).toBe('yes');
  });

  it('shows parallel requests one after another instead of denying the first', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    const answers: (string | undefined)[] = [];
    const agent: Agent = {
      id: 'coder',
      label: 'codex',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        const [a, b] = await Promise.all([
          o.onPermission!({ title: 'npm test', options: opts, kind: 'execute' }),
          o.onPermission!({ title: 'npm run build', options: opts, kind: 'execute' }),
        ]);
        answers.push(a, b);
        return { text: '끝', changes: [] };
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@codex 테스트하고 빌드해');
    const first = await waitUntil(() => r.state.messages.find((m) => m.permission));
    expect([first.permission?.title, first.permission?.more]).toEqual(['npm test', 1]);
    r.answerPermission(first.id, first.permission!.id, 'yes');
    const second = await waitUntil(() => r.state.messages.find((m) => m.permission?.title === 'npm run build'));
    expect(second.permission?.more).toBeUndefined();
    r.answerPermission(second.id, second.permission!.id, 'no');
    await r.idle();
    expect(answers).toEqual(['yes', 'no']);
  });

  it('settles waiting requests when the mode menu switches to No break', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-'));
    let answer: string | undefined;
    const agent: Agent = {
      id: 'coder',
      label: 'codex',
      canReadFiles: true,
      async send(_p: string, o: SendOptions) {
        answer = await o.onPermission!({ title: 'npm test', options: opts, kind: 'execute' });
        return { text: '끝', changes: [] };
      },
    };
    const r = new ChatRoom({ cwd: dir, file: path.join(dir, 'c.json'), makeAgent: async () => agent, onChange: () => undefined });
    r.send('@codex 테스트해');
    await waitUntil(() => r.state.messages.find((m) => m.permission));
    r.setChatMode('nobreak');
    await r.idle();
    expect(answer).toBe('yes');
  });
});
