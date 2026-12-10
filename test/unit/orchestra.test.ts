import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentError, isTransient, OpenAIAgent, responseText, withRetry, type Agent, type AgentId, type SendOptions } from '../../src/orchestra/agents';
import { DEFAULT_CONFIG, mergeConfig, parseArgs } from '../../src/orchestra/config';
import { DEFAULT_SETTINGS, runOrchestra, type OrchestraSettings } from '../../src/orchestra/orchestrator';
import { buildBrief, parsePlan } from '../../src/orchestra/prompts';
import { Transcript } from '../../src/orchestra/transcript';
import { GitWorkspace, type Workspace } from '../../src/orchestra/workspace';
import { git } from '../../src/runner/git';

const plan = (summary: string) => `생각\n\`\`\`json\n{"summary": "${summary}", "steps": ["a", "b"], "files": ["src/x.ts"], "risks": [], "tests": ["npm test"]}\n\`\`\``;
const verdict = (v: 'pass' | 'changes_requested', message = 'fix it') =>
  `\`\`\`json\n{"verdict": "${v}", "findings": ${v === 'pass' ? '[]' : `[{"file": "src/x.ts", "line": 3, "severity": "high", "message": "${message}"}]`}}\n\`\`\``;

/** 받은 요청을 기록하고, 정해 둔 응답을 차례로 돌려주는 가짜 참여자 */
class FakeAgent implements Agent {
  readonly prompts: string[] = [];
  constructor(
    readonly id: AgentId,
    private readonly replies: (string | Error)[],
    readonly canReadFiles = true,
  ) {}
  get label() {
    return this.id.toUpperCase();
  }
  async send(prompt: string, _opts: SendOptions) {
    this.prompts.push(prompt);
    const r = this.replies.shift() ?? new AgentError('no more replies', false);
    if (r instanceof Error) throw r;
    return { text: r, sessionId: `${this.id}-session`, changes: [] };
  }
}

const workspace: Workspace = { snapshot: async () => undefined, changes: async () => ({ files: ['src/x.ts'], diff: '+x' }) };
const settings: OrchestraSettings = { ...DEFAULT_SETTINGS, retryDelayMs: 1 };

async function run(agents: { gpt?: Agent; cursor?: Agent; coder: Agent }, s: Partial<OrchestraSettings> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orchestra-'));
  const transcript = new Transcript(dir, { id: 't', request: '로그인 버튼 추가', cwd: dir });
  const result = await runOrchestra({ request: '로그인 버튼 추가', agents, workspace, transcript, settings: { ...settings, ...s } });
  await transcript.save();
  return { result, transcript, dir };
}

describe('runOrchestra', () => {
  it('consults both, debates, implements, and passes review', async () => {
    const gpt = new FakeAgent('gpt', [plan('GPT 설계'), plan('GPT 수정안'), verdict('pass')]);
    const cursor = new FakeAgent('cursor', [plan('Cursor 위치'), plan('Cursor 수정안'), verdict('pass')]);
    const coder = new FakeAgent('coder', ['done']);
    const { result, transcript, dir } = await run({ gpt, cursor, coder });

    expect(result.outcome).toBe('passed');
    expect(result.changes).toEqual(['src/x.ts']);
    // 토론에서는 상대의 답을 받는다.
    expect(gpt.prompts[1]).toContain('Cursor 위치');
    expect(cursor.prompts[1]).toContain('GPT 설계');
    // 코더는 두 수정안을 합친 지시서를 받는다.
    expect(coder.prompts[0]).toContain('GPT 수정안');
    expect(coder.prompts[0]).toContain('Cursor 수정안');
    expect(gpt.prompts[2]).toContain('+x');
    expect(transcript.data.sessions).toMatchObject({ gpt: 'gpt-session', cursor: 'cursor-session', coder: 'coder-session' });
    const md = await fs.readFile(path.join(dir, 'transcript.md'), 'utf8');
    expect(md).toContain('Outcome: passed');
    expect(await fs.readFile(path.join(dir, 'brief.md'), 'utf8')).toContain('# Coding brief');
  });

  it('sends review findings to the coder and re-reviews', async () => {
    const gpt = new FakeAgent('gpt', [plan('g'), verdict('changes_requested', 'null 처리 누락'), verdict('pass')]);
    const cursor = new FakeAgent('cursor', [plan('c'), verdict('pass'), verdict('pass')]);
    const coder = new FakeAgent('coder', ['done', 'fixed']);
    const { result } = await run({ gpt, cursor, coder }, { rounds: 0 });
    expect(result.outcome).toBe('passed');
    expect(coder.prompts[1]).toContain('null 처리 누락');
    expect(coder.prompts[1]).toContain('src/x.ts:3');
  });

  it('stops after maxFixes with the findings left', async () => {
    const gpt = new FakeAgent('gpt', [plan('g'), verdict('changes_requested'), verdict('changes_requested')]);
    const coder = new FakeAgent('coder', ['done', 'fixed']);
    const { result } = await run({ gpt, coder }, { rounds: 0, maxFixes: 1 });
    expect(result.outcome).toBe('changes_left');
    expect(result.findings).toHaveLength(1);
  });

  it('keeps going with one advisor when the other fails, and retries transient errors', async () => {
    const gpt = new FakeAgent('gpt', [new AgentError('timeout', true), plan('g'), verdict('pass')]);
    const cursor = new FakeAgent('cursor', [new AgentError('login required', false)]);
    const coder = new FakeAgent('coder', ['done']);
    const { result, transcript } = await run({ gpt, cursor, coder });
    expect(result.outcome).toBe('passed');
    expect(gpt.prompts).toHaveLength(3);
    // 한쪽만 남으면 토론을 건너뛴다.
    expect(gpt.prompts[1]).toBe(gpt.prompts[0]);
    const notes = transcript.data.turns.filter((t) => t.note).map((t) => t.text);
    expect(notes.some((n) => n.includes('retry 1/1'))).toBe(true);
    expect(notes.some((n) => n.includes('login required'))).toBe(true);
  });

  it('fails when every advisor fails', async () => {
    const gpt = new FakeAgent('gpt', [new AgentError('down', false)]);
    const coder = new FakeAgent('coder', []);
    const { result } = await run({ gpt, coder });
    expect(result.outcome).toBe('failed');
    expect(coder.prompts).toHaveLength(0);
  });

  it('inlines card documents for advisors that cannot read files', async () => {
    const gpt = new FakeAgent('gpt', [plan('g')], false);
    const coder = new FakeAgent('coder', ['done']);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orchestra-'));
    const card = { id: 'TASK-1', title: 'T', docs: { intent: 'i.md', spec: 's.md', plan: 'p.md' }, contents: { spec: '## Requirements\n- 버튼' } };
    await runOrchestra({
      request: 'r',
      card,
      agents: { gpt, coder },
      workspace,
      transcript: new Transcript(dir, { id: 't', request: 'r', cwd: dir }),
      settings: { ...settings, review: false },
    });
    expect(gpt.prompts[0]).toContain('- 버튼');
    expect(coder.prompts[0]).toContain('p.md');
  });
});

describe('helpers', () => {
  it('withRetry retries only retryable errors', async () => {
    let n = 0;
    await expect(withRetry(async () => (++n < 3 ? Promise.reject(new AgentError('x', true)) : 'ok'), { retries: 2, baseDelayMs: 1 })).resolves.toBe('ok');
    n = 0;
    await expect(withRetry(async () => (n++, Promise.reject(new AgentError('x', false))), { retries: 2, baseDelayMs: 1 })).rejects.toThrow('x');
    expect(n).toBe(1);
  });

  it('isTransient treats bad requests and auth errors as permanent', () => {
    expect(isTransient('{"type":"error","status":400,"error":{"code":"model_not_found"}}')).toBe(false);
    expect(isTransient('HTTP 401 Unauthorized')).toBe(false);
    expect(isTransient('{"status":429}')).toBe(true);
    expect(isTransient('stream disconnected')).toBe(true);
  });

  it('parsePlan reads the last plan block and buildBrief merges both', () => {
    expect(parsePlan(plan('s'))).toMatchObject({ summary: 's', steps: ['a', 'b'], files: ['src/x.ts'] });
    expect(parsePlan('no json')).toBeUndefined();
    const brief = buildBrief('req', undefined, plan('설계'), undefined);
    expect(brief).toContain('설계');
    expect(brief).toContain('(no answer)');
  });

  it('OpenAIAgent chains responses and maps HTTP errors', async () => {
    const bodies: Record<string, unknown>[] = [];
    const replies = [
      new Response(JSON.stringify({ id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] })),
      new Response(JSON.stringify({ error: { message: 'slow down' } }), { status: 429 }),
    ];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return replies.shift()!;
    }) as typeof fetch;
    const agent = new OpenAIAgent({ id: 'gpt', label: 'GPT', apiKey: 'k', model: 'm', fetchImpl });
    expect((await agent.send('a', { timeoutMs: 1000 })).text).toBe('hi');
    const err = await agent.send('b', { timeoutMs: 1000 }).catch((e: AgentError) => e);
    expect(err).toMatchObject({ retryable: true });
    expect(bodies[1]).toMatchObject({ previous_response_id: 'resp_1', input: 'b' });
    expect(responseText({ output_text: ' x ' })).toBe('x');
  });

  it('parseArgs and mergeConfig apply options over the file config', () => {
    const a = parseArgs(['--coder', 'codex', '--no-cursor', '--rounds', '2', '--card', 'TASK-5', '버튼', '추가'], '/repo');
    expect(a.request).toBe('버튼 추가');
    expect(a.card).toBe('TASK-5');
    const cfg = mergeConfig(mergeConfig(DEFAULT_CONFIG, { coder: { tool: 'cursor', force: 'true' }, consultTimeoutMin: 3 }), a.file);
    expect(cfg.coder).toEqual({ tool: 'codex', options: { force: 'true' } });
    expect(cfg.cursor.enabled).toBe(false);
    expect(cfg.settings).toMatchObject({ rounds: 2, consultTimeoutMs: 180_000 });
    expect(() => parseArgs(['--bogus'], '/')).toThrow('unknown option');
  });
});

describe('GitWorkspace', () => {
  it('reports only changes made after the snapshot, excluding ignored paths', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orchestra-ws-'));
    await git(dir, ['init', '-q']);
    await fs.writeFile(path.join(dir, 'a.txt'), '1\n');
    await fs.writeFile(path.join(dir, 'b.txt'), '1\n');
    await git(dir, ['add', '-A']);
    await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
    // 시작 전에 이미 고쳐져 있던 파일과 새 파일
    await fs.writeFile(path.join(dir, 'a.txt'), 'dirty\n');
    await fs.writeFile(path.join(dir, 'old.txt'), 'x\n');
    const ws = new GitWorkspace(dir, ['.agent-board/local']);
    await ws.snapshot();
    await fs.writeFile(path.join(dir, 'b.txt'), '2\n');
    await fs.writeFile(path.join(dir, 'new.txt'), 'hello\n');
    await fs.mkdir(path.join(dir, '.agent-board/local/orchestra'), { recursive: true });
    await fs.writeFile(path.join(dir, '.agent-board/local/orchestra/log.txt'), 'x');
    const c = await ws.changes();
    expect(c.files.sort()).toEqual(['b.txt', 'new.txt']);
    expect(c.diff).toContain('+2');
    expect(c.diff).toContain('+hello');
    expect(c.diff).not.toContain('dirty');
  });
});
