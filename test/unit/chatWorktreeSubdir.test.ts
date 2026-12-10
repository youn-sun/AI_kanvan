import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyChanges, collectChanges, prepareWorktree, repoTop } from '../../src/runner/chatWorktree';

describe('chat worktree when the workspace is a subfolder of the repository', () => {
  it('works in the same subfolder and applies changes back to that subfolder', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wt-sub-')));
    const top = path.join(tmp, 'repo');
    const sub = path.join(top, 'app');
    await fs.mkdir(sub, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: top });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    await fs.writeFile(path.join(sub, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-qm', 'init');

    expect(await repoTop(sub)).toEqual({ top, prefix: 'app/' });
    const wt = path.join(tmp, 'wt');
    const base = await prepareWorktree(top, wt);
    // 에이전트는 worktree 안의 같은 하위 폴더에서 일한다.
    await fs.writeFile(path.join(wt, 'app', 'a.txt'), 'two\n');
    await fs.writeFile(path.join(wt, 'app', 'b.txt'), 'new\n');
    const changes = await collectChanges(path.join(wt, 'app'), base);
    expect(changes.files.sort()).toEqual(['app/a.txt', 'app/b.txt']);
    const result = await applyChanges(top, base, changes, false);
    expect(result.applied.sort()).toEqual(['app/a.txt', 'app/b.txt']);
    expect(await fs.readFile(path.join(sub, 'a.txt'), 'utf8')).toBe('two\n');
    expect(await fs.readFile(path.join(sub, 'b.txt'), 'utf8')).toBe('new\n');
    // 하위 폴더 안에 또 app/ 폴더가 생기지 않는다.
    await expect(fs.stat(path.join(sub, 'app'))).rejects.toThrow();
    execFileSync('git', ['worktree', 'remove', '--force', wt], { cwd: top });
    await fs.rm(tmp, { recursive: true, force: true });
  });
});
