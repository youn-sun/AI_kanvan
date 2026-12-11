import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Agent, SendOptions } from '../../src/orchestra/agents';
import { ChatRoom, type ChatAgentId, type ChatWorktrees } from '../../src/orchestra/chat';
import { applyChanges, chatWorktreePath, collectChanges, prepareWorktree } from '../../src/runner/chatWorktree';

let parent: string;
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

beforeEach(async () => {
  parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chatwt-room-')));
  root = path.join(parent, 'repo');
  await fs.mkdir(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@t');
  git(root, 'config', 'user.name', 't');
  await fs.writeFile(path.join(root, 'a.txt'), 'a1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
});

afterEach(async () => {
  // 채팅방은 대화 파일을 조금 늦게 저장한다. 저장이 끝난 뒤 지운다.
  await new Promise((r) => setTimeout(r, 300));
  await fs.rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function worktrees(): ChatWorktrees {
  return {
    enabled: () => true,
    prepare: async (agent) => {
      const cwd = chatWorktreePath(root, 'main', agent);
      return { cwd, base: await prepareWorktree(root, cwd) };
    },
    collect: (cwd, base) => collectChanges(cwd, base),
    apply: (base, changes, force) => applyChanges(root, base, changes, force),
  };
}

/** 받은 작업 폴더(cwd)에 파일을 쓰는 에이전트. 쓰는 폴더와 리뷰어로 받은 폴더를 기록한다 */
function agents(writes: Partial<Record<ChatAgentId, Record<string, string>>>, after: Partial<Record<ChatAgentId, () => Promise<boolean>>> = {}) {
  const seen: { id: ChatAgentId; readOnly: boolean; cwd?: string; prompt?: string }[] = [];
  const makeAgent = async (id: ChatAgentId, readOnly: boolean, _session: string | undefined, cwd?: string): Promise<Agent> => {
    const entry: { id: ChatAgentId; readOnly: boolean; cwd?: string; prompt?: string } = { id, readOnly, cwd };
    seen.push(entry);
    return {
      id: 'coder',
      label: id,
      canReadFiles: true,
      async send(prompt: string, _o: SendOptions) {
        entry.prompt = prompt;
        if (!readOnly) {
          for (const [file, text] of Object.entries(writes[id] ?? {})) await fs.writeFile(path.join(cwd ?? root, file), text);
          // 순서를 정한다: 조건이 맞을 때까지(예: 다른 에이전트의 변경이 저장소에 반영될 때까지) 끝내지 않는다.
          const end = Date.now() + 10_000;
          while (after[id] && !(await after[id]!()) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
        }
        return { text: `${id} done`, changes: [] };
      },
    };
  };
  return { seen, makeAgent };
}

/** Claude의 변경이 저장소에 반영됐는지 */
const claudeApplied = async () => (await fs.readFile(path.join(root, 'a.txt'), 'utf8').catch(() => '')) === 'claude\n';

describe('ChatRoom with per-agent worktrees', () => {
  it('runs each writer in its own worktree and copies the changes back when the reply ends', async () => {
    const { seen, makeAgent } = agents({ claude: { 'b.txt': 'from claude\n' } });
    const r = new ChatRoom({ cwd: root, file: path.join(parent, 'room.json'), makeAgent, onChange: () => undefined, worktrees: worktrees() });
    r.send('@claude b.txt 만들어');
    await r.idle();
    expect(seen[0]).toMatchObject({ id: 'claude', readOnly: false, cwd: chatWorktreePath(root, 'main', 'claude') });
    // 에이전트에게 자기 worktree에서만 고치라고 알린다.
    expect(seen[0]!.prompt).toContain(`your own copy of the project: ${chatWorktreePath(root, 'main', 'claude')}`);
    expect(await fs.readFile(path.join(root, 'b.txt'), 'utf8')).toBe('from claude\n');
    expect(r.state.messages[1]).toMatchObject({ status: 'done', changes: ['b.txt'] });
    expect(r.state.messages[1]!.worktreeApply).toBeUndefined();
  });

  it('stops with an apply button when two agents changed the same file, and overwrites or discards on request', async () => {
    // Claude가 먼저 끝나 반영되고, 늦게 끝난 Codex는 같은 파일이 이미 바뀌어 멈춘다.
    const { makeAgent } = agents({ claude: { 'a.txt': 'claude\n' }, codex: { 'a.txt': 'codex\n', 'c.txt': 'codex only\n' } }, { codex: claudeApplied });
    const r = new ChatRoom({ cwd: root, file: path.join(parent, 'room.json'), makeAgent, onChange: () => undefined, worktrees: worktrees() });
    r.send('@all a.txt 고쳐');
    await r.idle();
    const codex = r.state.messages.find((m) => m.from === 'codex')!;
    expect(codex.worktreeApply?.conflicts).toEqual(['a.txt']);
    // 일부만 반영하지 않는다.
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('claude\n');
    await expect(fs.access(path.join(root, 'c.txt'))).rejects.toThrow();
    await r.resolveWorktree(codex.id, 'apply');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('codex\n');
    expect(await fs.readFile(path.join(root, 'c.txt'), 'utf8')).toBe('codex only\n');
    expect(r.state.messages.find((m) => m.id === codex.id)!.worktreeApply).toBeUndefined();
  });

  it('leaves the workspace untouched when the user discards a stopped change', async () => {
    const { makeAgent } = agents({ claude: { 'a.txt': 'claude\n' }, codex: { 'a.txt': 'codex\n' } }, { codex: claudeApplied });
    const r = new ChatRoom({ cwd: root, file: path.join(parent, 'room.json'), makeAgent, onChange: () => undefined, worktrees: worktrees() });
    r.send('@all a.txt 고쳐');
    await r.idle();
    const codex = r.state.messages.find((m) => m.from === 'codex')!;
    await r.resolveWorktree(codex.id, 'discard');
    expect(await fs.readFile(path.join(root, 'a.txt'), 'utf8')).toBe('claude\n');
    const after = r.state.messages.find((m) => m.id === codex.id)!;
    expect(after.worktreeApply).toBeUndefined();
    expect(after.changes).toBeUndefined();
  });

  it('works in the workspace itself in read-only mode or when worktrees are off', async () => {
    const { seen, makeAgent } = agents({});
    const off = { ...worktrees(), enabled: () => false };
    const r = new ChatRoom({ cwd: root, file: path.join(parent, 'room.json'), makeAgent, onChange: () => undefined, worktrees: off });
    r.send('@claude 설명해');
    await r.idle();
    const ro = new ChatRoom({ cwd: root, file: path.join(parent, 'room2.json'), makeAgent, onChange: () => undefined, worktrees: worktrees() });
    ro.setAllowEdits(false);
    ro.send('@claude 설명해');
    await ro.idle();
    expect(seen.map((s) => s.cwd)).toEqual([undefined, undefined]);
  });
});
