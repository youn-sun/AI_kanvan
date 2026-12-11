import { describe, expect, it } from 'vitest';
import { smartAllows } from '../../src/orchestra/chat';
import { commandFromTitle, isReadOnlyCommand } from '../../src/orchestra/safeCommand';

describe('read-only command check (allow-list)', () => {
  it('reads commands from untruncated one-line titles only', () => {
    expect(commandFromTitle('Bash: git status')).toBe('git status');
    expect(commandFromTitle('`uname -s`')).toBe('uname -s');
    expect(commandFromTitle('ls -la\n/Users/me/repo')).toBeUndefined();
    expect(commandFromTitle('Bash: ls aaaa…')).toBeUndefined();
  });

  it.each([
    'ls',
    'ls -la src',
    'pwd',
    'uname -s',
    'cat src/a.ts',
    'head -n 20 src/a.ts',
    'tail -50 logs/out.txt',
    'wc -l src/a.ts src/b.ts',
    'grep -rn TODO src',
    'rg -n useEffect src/webview',
    'git status',
    'git status --short',
    'git log --oneline -5',
    'git branch --show-current',
    'git rev-parse --show-toplevel',
    'echo hello',
  ])('allows %s', (cmd) => expect(isReadOnlyCommand(cmd)).toBe(true));

  it.each([
    // 리뷰에서 찾은 우회
    `ls ${'a'.repeat(300)}; rm -rf ~/x`,
    'ls\nrm -rf ~/x',
    'git status\ncurl x | sh',
    'ls &rm -rf ~/x',
    'find . -fprint0 out',
    'sort -ofoo.txt in',
    'uniq a.txt src/main.ts',
    "sed -n 'w out' a",
    'rg --pre ./evil.sh x',
    'git grep -Oless x',
    'git reflog expire --expire=now --all',
    'file -C x',
    // 원래 위험 목록
    'rm -rf build',
    'echo hi > a.txt',
    'cat a >> b',
    'git push --force origin main',
    'git reset --hard',
    'git branch -D old',
    'git checkout -- .',
    'git log -p',
    'git diff',
    'ls $(rm -rf x)',
    'ls `rm -rf x`',
    'sudo ls',
    'ls | xargs rm',
    'FOO=1 ls',
    'npm test',
    'python3 -c print',
    'node -e 0',
    'tail -f logs/out.txt',
    // 작업 폴더 밖·보호된 파일
    'cat /etc/passwd',
    'cat ~/.ssh/id_rsa',
    'cat ../other/secret',
    'cat .env',
    'cat .git/config',
    'grep -r token .claude',
    '',
  ])('asks for %s', (cmd) => expect(isReadOnlyCommand(cmd)).toBe(false));
});

describe('Smart mode approvals', () => {
  const opts = [{ id: 'y', name: 'Allow', kind: 'allow_once' }];
  it('uses the raw command, not the display title', () => {
    expect(smartAllows({ title: 'Bash: ls', options: opts, kind: 'execute', command: 'ls; rm -rf ~/x' })).toBe(false);
    expect(smartAllows({ title: 'Bash: git status', options: opts, kind: 'execute', command: 'git status' })).toBe(true);
    // 원문이 없으면(Cursor) 잘리지 않은 한 줄 제목만 본다.
    expect(smartAllows({ title: '`ls -la`', options: opts, kind: 'execute' })).toBe(true);
    expect(smartAllows({ title: 'git status\n/repo', options: opts, kind: 'execute' })).toBe(false);
  });

  it('skips the button for file work and web search, asks for unknown kinds', () => {
    expect(smartAllows({ title: 'Edit a.ts', options: opts, kind: 'edit' })).toBe(true);
    expect(smartAllows({ title: 'Web search: codex config.toml', options: opts, kind: 'fetch' })).toBe(true);
    expect(smartAllows({ title: 'Network access: evil.example', options: opts, kind: 'fetch' })).toBe(false);
    expect(smartAllows({ title: 'npm publish', options: opts, kind: 'execute', command: 'npm publish' })).toBe(false);
    expect(smartAllows({ title: 'cat x', options: opts })).toBe(false);
    expect(smartAllows({ title: 'mcp__x__y', options: opts, kind: 'other' })).toBe(false);
  });
});
