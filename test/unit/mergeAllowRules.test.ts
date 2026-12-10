import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeAllowRules } from '../../src/runner/chatWorktree';

describe('mergeAllowRules', () => {
  it('adds rules learned in a worktree to the repo settings, keeping hooks and avoiding duplicates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'allow-'));
    const from = path.join(dir, 'wt', '.claude', 'settings.local.json');
    const to = path.join(dir, 'repo', '.claude', 'settings.local.json');
    await fs.mkdir(path.dirname(from), { recursive: true });
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.writeFile(from, JSON.stringify({ hooks: { Stop: [] }, permissions: { allow: ['Bash(npm test)', 'Bash(ls)'] } }));
    await fs.writeFile(to, JSON.stringify({ hooks: { SessionStart: [{ hooks: [] }] }, permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm:*)'] } }));
    expect(await mergeAllowRules(from, to)).toEqual(['Bash(npm test)']);
    expect(await mergeAllowRules(from, to)).toEqual([]);
    const saved = JSON.parse(await fs.readFile(to, 'utf8'));
    expect(saved.permissions).toEqual({ allow: ['Bash(ls)', 'Bash(npm test)'], deny: ['Bash(rm:*)'] });
    expect(saved.hooks).toEqual({ SessionStart: [{ hooks: [] }] });
    // 원본 설정이 없거나 깨져도 아무것도 하지 않는다.
    expect(await mergeAllowRules(path.join(dir, 'missing.json'), to)).toEqual([]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
