import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Agent, SendOptions } from '../../src/orchestra/agents';
import { ChatRoom, ChatWorkspace } from '../../src/orchestra/chat';
import { changesSince, planRestore, restore, snapshot } from '../../src/runner/checkpoint';

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

async function repo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ckpt-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 't');
  await fs.writeFile(path.join(dir, 'a.txt'), 'a1\n');
  await fs.writeFile(path.join(dir, 'c.txt'), 'c1\n');
  await fs.writeFile(path.join(dir, '.gitignore'), 'ignored.txt\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  return dir;
}

const read = (dir: string, f: string) => fs.readFile(path.join(dir, f), 'utf8').catch(() => undefined);

describe('planRestore', () => {
  it('restores modified/deleted files and removes added ones', () => {
    expect(planRestore(['M', 'a.txt', 'A', '이름\t포함.txt', 'D', 'old.txt', ''].join('\0'))).toEqual({
      restore: ['a.txt', 'old.txt'],
      remove: ['이름\t포함.txt'],
    });
  });
});

describe('checkpoint snapshot/restore', () => {
  it('rewinds the working tree to the snapshot, including uncommitted and untracked state, without touching the index', async () => {
    const dir = await repo();
    // 체크포인트 시점: 커밋 안 된 수정과 추적 안 하는 파일이 있다.
    await fs.writeFile(path.join(dir, 'a.txt'), 'a2-uncommitted\n');
    await fs.writeFile(path.join(dir, 'u.txt'), 'untracked\n');
    git(dir, 'add', 'a.txt'); // 사용자가 스테이징해 둔 상태
    const cachedBefore = git(dir, 'diff', '--cached');
    const tree = await snapshot(dir);
    expect(tree).toMatch(/^[0-9a-f]{40,}$/);
    // 스냅숏은 인덱스를 바꾸지 않는다.
    expect(git(dir, 'diff', '--cached')).toBe(cachedBefore);

    // 에이전트가 고친다: 수정, 새 파일, 삭제. 무시 파일도 만든다.
    await fs.writeFile(path.join(dir, 'a.txt'), 'a3-agent\n');
    await fs.writeFile(path.join(dir, 'new.txt'), 'new\n');
    await fs.rm(path.join(dir, 'c.txt'));
    await fs.writeFile(path.join(dir, 'ignored.txt'), 'keep me\n');

    const plan = await changesSince(dir, tree!);
    expect(plan.restore.sort()).toEqual(['a.txt', 'c.txt']);
    expect(plan.remove).toEqual(['new.txt']);

    await restore(dir, tree!);
    expect(await read(dir, 'a.txt')).toBe('a2-uncommitted\n');
    expect(await read(dir, 'c.txt')).toBe('c1\n');
    expect(await read(dir, 'new.txt')).toBeUndefined();
    expect(await read(dir, 'u.txt')).toBe('untracked\n');
    // .gitignore 대상은 건드리지 않는다.
    expect(await read(dir, 'ignored.txt')).toBe('keep me\n');
    // 인덱스(스테이징)는 그대로다.
    expect(git(dir, 'diff', '--cached')).toBe(cachedBefore);
    expect((await changesSince(dir, tree!)).restore).toEqual([]);
  });

  it('returns undefined outside a git repository', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nogit-'));
    expect(await snapshot(dir)).toBeUndefined();
  });

  it('preserves edits made after the user inspected the restore plan', async () => {
    const dir = await repo();
    const tree = (await snapshot(dir))!;
    const file = path.join(dir, '한글 [파일].txt');
    await fs.writeFile(file, 'first edit');
    const confirmed = (await snapshot(dir))!;
    expect((await changesSince(dir, tree, confirmed)).remove).toEqual(['한글 [파일].txt']);
    await fs.writeFile(file, 'later edit');
    expect(await restore(dir, tree, confirmed)).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('later edit');
    const current = (await snapshot(dir))!;
    expect(await restore(dir, tree, current)).toEqual({ restore: [], remove: ['한글 [파일].txt'] });
  });

  it('resolves changes relative to the workspace when it is a Git subfolder', async () => {
    const dir = await repo();
    const subfolder = path.join(dir, 'project');
    await fs.mkdir(subfolder);
    await fs.writeFile(path.join(subfolder, 'code.txt'), 'original');
    const before = (await snapshot(subfolder))!;
    await fs.writeFile(path.join(subfolder, 'code.txt'), 'edited');
    expect(await changesSince(subfolder, before)).toEqual({ restore: ['code.txt'], remove: [] });
    await restore(subfolder, before);
    expect(await read(subfolder, 'code.txt')).toBe('original');
  });

  it('preserves ignored files when restoring a file would replace their directory', async () => {
    const dir = await repo();
    const entry = path.join(dir, 'entry');
    await fs.appendFile(path.join(dir, '.gitignore'), 'entry/ignored.txt\n');
    await fs.writeFile(entry, 'original');
    const before = (await snapshot(dir))!;
    await fs.unlink(entry);
    await fs.mkdir(entry);
    await fs.writeFile(path.join(entry, 'ignored.txt'), 'keep me');
    await fs.writeFile(path.join(dir, 'new.txt'), 'also keep me');

    await expect(restore(dir, before)).rejects.toThrow('unlisted files');
    expect(await read(entry, 'ignored.txt')).toBe('keep me');
    expect(await read(dir, 'new.txt')).toBe('also keep me');
  });

  it('preserves an ignored file in place of a directory that would be restored', async () => {
    const dir = await repo();
    const entry = path.join(dir, 'entry');
    await fs.mkdir(entry);
    await fs.writeFile(path.join(entry, 'old.txt'), 'tracked file');
    git(dir, 'add', '--', 'entry/old.txt');
    await fs.appendFile(path.join(dir, '.gitignore'), 'entry\n');
    const before = (await snapshot(dir))!;
    await fs.unlink(path.join(entry, 'old.txt'));
    await fs.rmdir(entry);
    await fs.writeFile(entry, 'ignored file');

    await expect(restore(dir, before)).rejects.toThrow('unlisted file above');
    expect(await read(dir, 'entry')).toBe('ignored file');
  });
});

describe('ChatWorkspace (rewind across chat tabs)', () => {
  const slowAgent = (): Agent => ({
    id: 'coder',
    label: 'x',
    canReadFiles: true,
    send: (_p: string, o: SendOptions) =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ text: 'ok', changes: [] }), 50);
        o.signal?.addEventListener('abort', () => clearTimeout(t));
      }),
  });
  const tab = (dir: string, name: string) =>
    new ChatRoom({ cwd: dir, file: path.join(dir, `${name}.json`), makeAgent: async () => slowAgent(), onChange: () => undefined });

  it('blocks rewind in one tab while another tab is still running', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-'));
    const ws = new ChatWorkspace();
    const a = tab(dir, 'a');
    const b = tab(dir, 'b');
    ws.rooms.add(a);
    ws.rooms.add(b);
    expect(ws.busy()).toBe(false);
    // 탭 B만 일하는 중이어도 탭 A의 되돌리기는 막혀야 한다(같은 작업 트리).
    b.send('@claude 고쳐');
    expect(a.busy()).toBe(false);
    expect(ws.busy()).toBe(true);
    await b.idle();
    expect(ws.busy()).toBe(false);
  });

  it('allows only one restore at a time and makes sends wait for it', async () => {
    const ws = new ChatWorkspace();
    let release!: () => void;
    const first = ws.lockRestore(() => new Promise<string>((r) => (release = () => r('done'))));
    expect(ws.busy()).toBe(true);
    // 복원 중 두 번째 복원은 거절한다.
    expect(await ws.lockRestore(async () => 'second')).toBeUndefined();
    let waited = false;
    const send = ws.idleRestore().then(() => (waited = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(waited).toBe(false);
    release();
    expect(await first).toBe('done');
    await send;
    expect(waited).toBe(true);
    expect(ws.busy()).toBe(false);
  });
});

describe('ChatRoom checkpoint', () => {
  it('takes a checkpoint before write-mode replies only', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ckroom-'));
    let n = 0;
    const agent: Agent = { id: 'coder', label: 'x', canReadFiles: true, send: async (_p: string, _o: SendOptions) => ({ text: 'ok', changes: ['a.ts'] }) };
    const r = new ChatRoom({
      cwd: dir,
      file: path.join(dir, 'c.json'),
      makeAgent: async () => agent,
      onChange: () => undefined,
      checkpoint: async () => `tree-${++n}`,
    });
    r.send('@claude 고쳐');
    await r.idle();
    expect(r.state.messages[1]!.checkpoint).toEqual({ tree: 'tree-1' });
    r.setAllowEdits(false);
    r.send('@claude 설명해');
    await r.idle();
    expect(r.state.messages[3]!.checkpoint).toBeUndefined();
  });
});
