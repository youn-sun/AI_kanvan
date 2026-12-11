import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { limitPlan, restore, snapshot } from '../../src/runner/checkpoint';

describe('rewind only the files the AI changed', () => {
  it('limits a plan to the chosen files', () => {
    expect(limitPlan({ restore: ['a', 'b'], remove: ['c'] }, ['a', 'c'])).toEqual({ restore: ['a'], remove: ['c'] });
    expect(limitPlan({ restore: ['a'], remove: [] })).toEqual({ restore: ['a'], remove: [] });
  });

  it("restores the AI's files and keeps the user's own edits", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-only-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    await fs.writeFile(path.join(dir, 'ai.txt'), 'before\n');
    await fs.writeFile(path.join(dir, 'mine.txt'), 'before\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    const tree = (await snapshot(dir))!;
    await fs.writeFile(path.join(dir, 'ai.txt'), 'ai edit\n');
    await fs.writeFile(path.join(dir, 'new-by-ai.txt'), 'x\n');
    await fs.writeFile(path.join(dir, 'mine.txt'), 'my edit\n');
    const done = await restore(dir, tree, undefined, ['ai.txt', 'new-by-ai.txt']);
    expect(done).toEqual({ restore: ['ai.txt'], remove: ['new-by-ai.txt'] });
    expect(await fs.readFile(path.join(dir, 'ai.txt'), 'utf8')).toBe('before\n');
    await expect(fs.stat(path.join(dir, 'new-by-ai.txt'))).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, 'mine.txt'), 'utf8')).toBe('my edit\n');
    await fs.rm(dir, { recursive: true, force: true });
  });
});
