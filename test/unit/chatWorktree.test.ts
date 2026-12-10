import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyChanges, chatWorktreePath, collectChanges, prepareWorktree, removeWorktree } from '../../src/runner/chatWorktree';

let parent: string;
let root: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const read = (p: string) => fs.readFile(p, 'utf8');

beforeEach(async () => {
  parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'chatwt-')));
  root = path.join(parent, 'repo');
  await fs.mkdir(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@t');
  git(root, 'config', 'user.name', 't');
  await fs.writeFile(path.join(root, '.gitignore'), 'node_modules/\n.claude/settings.local.json\n');
  await fs.writeFile(path.join(root, 'a.txt'), 'a1\n');
  await fs.writeFile(path.join(root, 'b.txt'), 'b1\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
  // 커밋하지 않은 변경과 새 파일, 무시되는 의존성 폴더와 Hook 설정
  await fs.writeFile(path.join(root, 'b.txt'), 'b2 (uncommitted)\n');
  await fs.writeFile(path.join(root, 'c.txt'), 'c new\n');
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), '');
  await fs.mkdir(path.join(root, '.claude'));
  await fs.writeFile(path.join(root, '.claude', 'settings.local.json'), '{"hooks":{}}');
});

afterEach(async () => {
  await fs.rm(parent, { recursive: true, force: true });
});

describe('chat worktrees', () => {
  it('places worktrees next to card worktrees, per room and agent', () => {
    expect(chatWorktreePath('/w/repo', 'room 1', 'claude')).toBe('/w/repo-worktrees/chat/room_1/claude');
  });

  it('starts from the repository working tree, including uncommitted and new files', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    await prepareWorktree(root, wt);
    expect(await read(path.join(wt, 'b.txt'))).toBe('b2 (uncommitted)\n');
    expect(await read(path.join(wt, 'c.txt'))).toBe('c new\n');
    // 의존성은 링크로, Hook 설정은 복사로 들어온다(테스트·Hook이 돈다).
    expect((await fs.lstat(path.join(wt, 'node_modules'))).isSymbolicLink()).toBe(true);
    expect(await read(path.join(wt, '.claude', 'settings.local.json'))).toBe('{"hooks":{}}');
    // 저장소의 브랜치·인덱스는 그대로다(분리된 HEAD).
    expect(git(wt, 'branch', '--show-current').trim()).toBe('');
    expect(git(root, 'status', '--porcelain')).toContain(' M b.txt');
  });

  it('collects only what the agent changed and writes it back to the repository', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    const base = await prepareWorktree(root, wt);
    await fs.writeFile(path.join(wt, 'a.txt'), 'a2 by agent\n');
    await fs.rm(path.join(wt, 'c.txt'));
    await fs.mkdir(path.join(wt, 'src'));
    await fs.writeFile(path.join(wt, 'src', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    const changes = await collectChanges(wt, base);
    expect(changes.files.sort()).toEqual(['a.txt', 'c.txt', 'src/run.sh']);
    const res = await applyChanges(root, base, changes);
    expect(res).toEqual({ applied: changes.files, conflicts: [] });
    expect(await read(path.join(root, 'a.txt'))).toBe('a2 by agent\n');
    await expect(fs.access(path.join(root, 'c.txt'))).rejects.toThrow();
    expect((await fs.stat(path.join(root, 'src', 'run.sh'))).mode & 0o111).not.toBe(0);
    // 사용자의 커밋 안 한 변경은 그대로 남는다.
    expect(await read(path.join(root, 'b.txt'))).toBe('b2 (uncommitted)\n');
  });

  it('refuses to overwrite a file that changed in the repository since the turn started, unless forced', async () => {
    const wt = chatWorktreePath(root, 'r1', 'codex');
    const base = await prepareWorktree(root, wt);
    await fs.writeFile(path.join(wt, 'a.txt'), 'from agent\n');
    await fs.writeFile(path.join(wt, 'b.txt'), 'b from agent\n');
    // 그사이 사용자(또는 먼저 끝난 다른 에이전트)가 a.txt를 고쳤다.
    await fs.writeFile(path.join(root, 'a.txt'), 'from user\n');
    const changes = await collectChanges(wt, base);
    const res = await applyChanges(root, base, changes);
    expect(res).toEqual({ applied: [], conflicts: ['a.txt'] });
    // 일부만 반영하지 않는다.
    expect(await read(path.join(root, 'b.txt'))).toBe('b2 (uncommitted)\n');
    const forced = await applyChanges(root, base, changes, true);
    expect(forced.conflicts).toEqual([]);
    expect(await read(path.join(root, 'a.txt'))).toBe('from agent\n');
    expect(await read(path.join(root, 'b.txt'))).toBe('b from agent\n');
  });

  it('resyncs on the next turn, including changes made in the repository meanwhile', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    await prepareWorktree(root, wt);
    await fs.writeFile(path.join(wt, 'stray.txt'), 'left over\n');
    await fs.writeFile(path.join(root, 'a.txt'), 'a3 in repo\n');
    const base = await prepareWorktree(root, wt);
    expect(await read(path.join(wt, 'a.txt'))).toBe('a3 in repo\n');
    await expect(fs.access(path.join(wt, 'stray.txt'))).rejects.toThrow();
    expect((await collectChanges(wt, base)).files).toEqual([]);
  });

  it('keeps two agents apart and removes worktrees cleanly', async () => {
    const a = chatWorktreePath(root, 'r1', 'claude');
    const b = chatWorktreePath(root, 'r1', 'codex');
    const baseA = await prepareWorktree(root, a);
    const baseB = await prepareWorktree(root, b);
    await fs.writeFile(path.join(a, 'a.txt'), 'claude\n');
    await fs.writeFile(path.join(b, 'a.txt'), 'codex\n');
    // 먼저 끝난 쪽은 반영되고, 같은 파일을 고친 다른 쪽은 충돌로 멈춘다.
    expect((await applyChanges(root, baseA, await collectChanges(a, baseA))).conflicts).toEqual([]);
    expect((await applyChanges(root, baseB, await collectChanges(b, baseB))).conflicts).toEqual(['a.txt']);
    expect(await read(path.join(root, 'a.txt'))).toBe('claude\n');
    await removeWorktree(root, a);
    await removeWorktree(root, b);
    await expect(fs.access(a)).rejects.toThrow();
    // 저장소 자신만 남는다.
    expect(git(root, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
  });
});

describe('chat worktree apply safety', () => {
  it('checks and writes under one lock, so two agents finishing at once cannot both overwrite the same file', async () => {
    const a = chatWorktreePath(root, 'r1', 'claude');
    const b = chatWorktreePath(root, 'r1', 'codex');
    const baseA = await prepareWorktree(root, a);
    const baseB = await prepareWorktree(root, b);
    await fs.writeFile(path.join(a, 'a.txt'), 'claude\n');
    await fs.writeFile(path.join(b, 'a.txt'), 'codex\n');
    const [ca, cb] = await Promise.all([collectChanges(a, baseA), collectChanges(b, baseB)]);
    // 동시에 반영해도 한쪽만 쓰이고, 다른 쪽은 충돌로 멈춘다.
    const results = await Promise.all([applyChanges(root, baseA, ca), applyChanges(root, baseB, cb)]);
    expect(results.map((r) => r.applied.length).sort()).toEqual([0, 1]);
    expect(results.flatMap((r) => r.conflicts)).toEqual(['a.txt']);
    const winner = results[0]!.applied.length ? 'claude\n' : 'codex\n';
    expect(await read(path.join(root, 'a.txt'))).toBe(winner);
  });

  it('never writes or deletes outside the repository, even through .. or a linked folder', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    const base = await prepareWorktree(root, wt);
    await fs.writeFile(path.join(parent, 'outside.txt'), 'keep me\n');
    // 저장소 안에서 밖을 가리키는 링크 폴더
    await fs.symlink(parent, path.join(root, 'link'), 'dir');
    await fs.writeFile(path.join(wt, 'a.txt'), 'ok\n');
    const changes = await collectChanges(wt, base);
    // 조작된 경로를 섞는다(트리에 없으니 그대로면 "삭제"로 처리될 경로들).
    const res = await applyChanges(root, base, { tree: changes.tree, files: ['a.txt', 'x/../../outside.txt', 'link/outside.txt', '/etc/hosts', '.git/config'] }, true);
    expect(res.applied).toEqual(['a.txt']);
    expect(res.rejected).toEqual(['x/../../outside.txt', 'link/outside.txt', '/etc/hosts', '.git/config']);
    expect(await read(path.join(parent, 'outside.txt'))).toBe('keep me\n');
    expect(await read(path.join(root, 'a.txt'))).toBe('ok\n');
    await expect(fs.access(path.join(root, '.git', 'config'))).resolves.toBeUndefined();
  });

  it('does not follow a link created earlier in the same apply to delete outside files', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    const base = await prepareWorktree(root, wt);
    await fs.writeFile(path.join(parent, 'secret.txt'), 'outside\n');
    // 에이전트가 저장소 밖을 가리키는 링크를 만들었다. 같은 반영 목록 뒤에 그 링크 안의 "삭제"를 섞는다.
    await fs.symlink(parent, path.join(wt, 'link'));
    const changes = await collectChanges(wt, base);
    expect(changes.files).toEqual(['link']);
    const res = await applyChanges(root, base, { tree: changes.tree, files: ['link', 'link/secret.txt'] }, true);
    expect(res.applied).toEqual(['link']);
    expect(res.rejected).toEqual(['link/secret.txt']);
    expect(await read(path.join(parent, 'secret.txt'))).toBe('outside\n');
  });

  it('rejects .git in any case and at any depth', async () => {
    const wt = chatWorktreePath(root, 'r1', 'claude');
    const base = await prepareWorktree(root, wt);
    const config = await read(path.join(root, '.git', 'config'));
    const changes = await collectChanges(wt, base);
    const res = await applyChanges(root, base, { tree: changes.tree, files: ['.GIT/config', 'sub/.git/config', 'a/.Git/HEAD'] }, true);
    expect(res.applied).toEqual([]);
    expect(res.rejected).toEqual(['.GIT/config', 'sub/.git/config', 'a/.Git/HEAD']);
    expect(await read(path.join(root, '.git', 'config'))).toBe(config);
    await expect(fs.access(path.join(root, 'sub'))).rejects.toThrow();
  });
});
