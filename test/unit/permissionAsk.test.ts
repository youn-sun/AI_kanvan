import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { CliAgent } from '../../src/orchestra/agents';
import { codexAdapter } from '../../src/adapters/codex';
import { HOOK_MARKER, hasBoardPermissionHook } from '../../src/runner/hookInstall';
import { ALLOW_ONCE, ASK_ENV, GUARD_OPTIONS, REJECT_ONCE, alwaysAllowUpdates, answerFile, askOptions, guardDecision, guardSettings, isRiskyCommand, permissionDecision, permissionTitle } from '../../src/runner/permissionAsk';

const bash = (command: string, suggestions?: unknown[]) => ({
  hook_event_name: 'PermissionRequest',
  session_id: 's1',
  tool_name: 'Bash',
  tool_input: { command },
  ...(suggestions ? { permission_suggestions: suggestions } : {}),
});

describe('permission ask helpers', () => {
  it('titles requests by command, file or tool', () => {
    expect(permissionTitle(bash('npm test'))).toBe('Bash: npm test');
    expect(permissionTitle({ tool_name: 'Edit', tool_input: { file_path: 'src/a.ts' } })).toBe('Edit src/a.ts');
    expect(permissionTitle({ tool_name: 'mcp__x__y' })).toBe('mcp__x__y');
  });

  it('uses suggested allow rules for "always", saved to local settings', () => {
    const suggested = { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }] };
    expect(alwaysAllowUpdates(bash('npm test', [suggested, { type: 'addDirectories', directories: ['/x'] }]))).toEqual([
      { ...suggested, destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/x'], destination: 'session' },
    ]);
  });

  it('falls back to the exact call when nothing is suggested', () => {
    const only = [{ type: 'addDirectories', directories: ['/x'], destination: 'localSettings' }, { type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
    expect(alwaysAllowUpdates(bash('make build', only))).toEqual([
      { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'make build' }] },
      // 저장하지 않고 이번 세션에만. 모드 변경 제안은 따르지 않는다.
      { type: 'addDirectories', directories: ['/x'], destination: 'session' },
    ]);
    expect(alwaysAllowUpdates({ tool_name: 'mcp__gh__issue', tool_input: { n: 1 } })[0]!.rules).toEqual([{ toolName: 'mcp__gh__issue' }]);
    expect(alwaysAllowUpdates({ tool_name: 'Bash', tool_input: {} })).toEqual([]);
  });

  it('turns answers into hook decisions; no answer denies', () => {
    const d = (o?: string) => (permissionDecision(bash('ls'), o).hookSpecificOutput as { decision: Record<string, unknown> }).decision;
    expect(d('allow_once')).toEqual({ behavior: 'allow' });
    expect(d('allow_always').updatedPermissions).toHaveLength(1);
    expect(d('reject_once')).toMatchObject({ behavior: 'deny' });
    expect(String(d(undefined).message)).toContain('Nobody answered');
  });

  it('gives Codex only allow-once and deny, and never adds rule fields to its decision', () => {
    expect(askOptions('codex').map((o) => o.id)).toEqual(['allow_once', 'reject_once']);
    expect(askOptions('claude').map((o) => o.id)).toEqual(['allow_once', 'allow_always', 'reject_once']);
    const d = (o?: string) => (permissionDecision(bash('ls'), o, 'codex').hookSpecificOutput as { decision: Record<string, unknown> }).decision;
    expect(d('allow_once')).toEqual({ behavior: 'allow' });
    expect(d('allow_always')).toEqual({ behavior: 'allow' });
    expect(d('reject_once')).toMatchObject({ behavior: 'deny' });
    // Codex는 명령을 배열로 줄 수도 있다.
    expect(permissionTitle({ tool_name: 'Bash', tool_input: { command: ['npm', 'test'] } })).toBe('Bash: npm test');
  });

  it('turns on the Codex approval policy only when asked, and only with known values', () => {
    const base = { prompt: 'p', cwd: '/w', readOnly: false, addDirs: [] };
    expect(codexAdapter.buildLaunch({ ...base, options: { approval: 'on-request' } }).args).toEqual(expect.arrayContaining(['-c', 'approval_policy="on-request"']));
    expect(codexAdapter.buildLaunch({ ...base, resumeSessionId: 'S', options: { approval: 'on-request' } }).args).toEqual(expect.arrayContaining(['-c', 'approval_policy="on-request"']));
    expect(codexAdapter.buildLaunch(base).args.join(' ')).not.toContain('approval_policy');
    expect(codexAdapter.buildLaunch({ ...base, options: { approval: 'never"; rm -rf' } }).args.join(' ')).not.toContain('approval_policy');
  });

  it('detects whether the board PermissionRequest hook is installed for Codex', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-hooks-'));
    const file = path.join(tmp, 'hooks.json');
    expect(await hasBoardPermissionHook(file)).toBe(false);
    await fs.writeFile(file, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'echo other' }] }] } }));
    expect(await hasBoardPermissionHook(file)).toBe(false);
    await fs.writeFile(file, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: `${HOOK_MARKER} node hook.js codex inbox` }] }] } }));
    expect(await hasBoardPermissionHook(file)).toBe(true);
    await fs.rm(tmp, { recursive: true, force: true });
  });
});

/** 빌드된 hook.js에 요청을 넣고, 요청 파일이 생기면 answer를 쓴다. Hook의 출력을 돌려준다 */
async function runHook(input: Record<string, unknown>, answer: string | undefined, env: Record<string, string> = {}, tool = 'claude') {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-'));
  const askDir = path.join(tmp, 'ask');
  const child = spawn(process.execPath, [path.resolve('dist/hook.js'), tool, path.join(tmp, 'inbox')], {
    env: { ...process.env, [ASK_ENV]: askDir, ...env },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end(JSON.stringify(input));
  const done = new Promise<void>((r) => child.on('exit', () => r()));
  if (answer !== undefined) {
    for (let i = 0; i < 200; i++) {
      const files = await fs.readdir(askDir).catch(() => [] as string[]);
      const req = files.find((f) => f.endsWith('.request.json'));
      if (req) {
        const { id } = JSON.parse(await fs.readFile(path.join(askDir, req), 'utf8')) as { id: string };
        await fs.writeFile(path.join(askDir, answerFile(id)), JSON.stringify({ optionId: answer }));
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  await done;
  const inbox = await fs.readdir(path.join(tmp, 'inbox'));
  const left = await fs.readdir(askDir).catch(() => [] as string[]);
  await fs.rm(tmp, { recursive: true, force: true });
  return { out: out ? (JSON.parse(out) as { hookSpecificOutput?: { decision: Record<string, unknown> } }) : undefined, inbox, left };
}

describe('hook.js asks in the chat', () => {
  it('waits for the chat answer and returns the decision, still recording the event', async () => {
    const allow = await runHook(bash('npm test'), 'allow_always');
    expect(allow.out?.hookSpecificOutput?.decision).toMatchObject({ behavior: 'allow', updatedPermissions: [{ destination: 'localSettings' }] });
    expect(allow.inbox).toHaveLength(1);
    expect(allow.left).toEqual([]);
    const deny = await runHook(bash('rm -rf x'), 'reject_once');
    expect(deny.out?.hookSpecificOutput?.decision.behavior).toBe('deny');
  });

  it('asks for Codex too, answering only allow or deny (no rule saving fields)', async () => {
    const codexInput = { hook_event_name: 'PermissionRequest', session_id: 'c1', turn_id: 't1', tool_name: 'Bash', tool_input: { command: 'npm publish' } };
    const allow = await runHook(codexInput, 'allow_once', {}, 'codex');
    expect(allow.out).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(allow.inbox).toHaveLength(1);
    const deny = await runHook(codexInput, 'reject_once', {}, 'codex');
    expect(deny.out?.hookSpecificOutput?.decision).toMatchObject({ behavior: 'deny' });
  });

  it('does not wait outside board runs or for other events', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-'));
    const started = Date.now();
    const child = spawn(process.execPath, [path.resolve('dist/hook.js'), 'claude', path.join(tmp, 'inbox')], { env: { ...process.env, [ASK_ENV]: '' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stdin.end(JSON.stringify(bash('ls')));
    await new Promise((r) => child.on('exit', r));
    expect(out).toBe('');
    expect(Date.now() - started).toBeLessThan(3000);
    await fs.rm(tmp, { recursive: true, force: true });
    const other = await runHook({ hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Bash' }, undefined);
    expect(other.out).toBeUndefined();
  });
});

describe('CliAgent permission watcher', () => {
  it('asks parallel requests one at a time, so the chat does not cancel the first one', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-watch-'));
    const agent = new CliAgent({ id: 'coder', label: 'claude', adapter: claudeAdapter, binary: 'claude', cwd: tmp, readOnly: false, logDir: path.join(tmp, 'logs') });
    let open = 0;
    let maxOpen = 0;
    const asked: string[] = [];
    const watcher = await (agent as unknown as {
      watchPermissions: (fn: (req: { title: string }) => Promise<string | undefined>) => Promise<{ dir: string; close: () => Promise<void> }>;
    }).watchPermissions(async (req) => {
      open += 1;
      maxOpen = Math.max(maxOpen, open);
      asked.push(req.title);
      await new Promise((r) => setTimeout(r, 150));
      open -= 1;
      return 'allow_once';
    });
    // Hook 두 개가 거의 동시에 요청을 쓴다.
    // 요청 ID는 hook.js가 만드는 형식(밀리초-고해상도 시각-무작위)이어야 한다.
    for (const [id, t] of [['000000000000001-1-aaaaaaaa', 'a'], ['000000000000001-2-bbbbbbbb', 'b']]) {
      await fs.writeFile(path.join(watcher.dir, `${id}.request.json`), JSON.stringify({ id, title: `Bash: ${t}` }));
    }
    const end = Date.now() + 5000;
    const answered = async () => (await fs.readdir(watcher.dir)).filter((f) => f.endsWith('.answer.json')).length;
    while ((await answered()) < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(await answered()).toBe(2);
    expect(asked).toEqual(['Bash: a', 'Bash: b']);
    expect(maxOpen).toBe(1);
    await watcher.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
});

describe('CliAgent permission watcher when the hook gives up', () => {
  it('withdraws a request whose file the hook removed, moves on to the next, and writes no stale answer', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-gone-'));
    const agent = new CliAgent({ id: 'coder', label: 'claude', adapter: claudeAdapter, binary: 'claude', cwd: tmp, readOnly: false, logDir: path.join(tmp, 'logs') });
    const asked: string[] = [];
    const withdrawnTitles: string[] = [];
    const watcher = await (agent as unknown as {
      watchPermissions: (fn: (req: { title: string }, signal?: AbortSignal) => Promise<string | undefined>) => Promise<{ dir: string; close: () => Promise<void> }>;
    }).watchPermissions(
      (req, signal) =>
        new Promise((resolve) => {
          asked.push(req.title);
          // 첫 요청은 사람이 답하지 않는다(거둘 때까지 기다린다). 두 번째는 바로 허용한다.
          if (req.title === 'Bash: b') return resolve('allow_once');
          signal?.addEventListener('abort', () => {
            withdrawnTitles.push(req.title);
            resolve(undefined);
          });
        }),
    );
    const first = '000000000000001-1-aaaaaaaa';
    const second = '000000000000001-2-bbbbbbbb';
    await fs.writeFile(path.join(watcher.dir, `${first}.request.json`), JSON.stringify({ id: first, title: 'Bash: a' }));
    await fs.writeFile(path.join(watcher.dir, `${second}.request.json`), JSON.stringify({ id: second, title: 'Bash: b' }));
    const waitFor = async (ok: () => Promise<boolean> | boolean) => {
      const end = Date.now() + 5000;
      while (!(await ok()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    };
    await waitFor(() => asked.length === 1);
    expect(asked).toEqual(['Bash: a']);
    // Hook이 답을 포기하고 요청 파일을 지운다.
    await fs.rm(path.join(watcher.dir, `${first}.request.json`));
    await waitFor(async () => (await fs.readdir(watcher.dir)).includes(`${second}.answer.json`));
    expect(withdrawnTitles).toEqual(['Bash: a']);
    expect(asked).toEqual(['Bash: a', 'Bash: b']);
    const files = await fs.readdir(watcher.dir);
    expect(files).toContain(`${second}.answer.json`);
    expect(files).not.toContain(`${first}.answer.json`);
    await watcher.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
});

describe('CliAgent permission watcher race with the hook', () => {
  it('removes the answer it just wrote when the hook dropped the request at that moment', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ask-race-'));
    const agent = new CliAgent({ id: 'coder', label: 'claude', adapter: claudeAdapter, binary: 'claude', cwd: tmp, readOnly: false, logDir: path.join(tmp, 'logs') });
    const id = '000000000000001-1-cccccccc';
    let answered = false;
    const watcher = await (agent as unknown as {
      watchPermissions: (fn: (req: { title: string }) => Promise<string | undefined>) => Promise<{ dir: string; close: () => Promise<void> }>;
    }).watchPermissions(async () => 'allow_once');
    // 답 파일을 옮기기 직전에 Hook이 포기하고 요청 파일을 지운 상황
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(answerFile(id))) {
        await fs.rm(path.join(watcher.dir, `${id}.request.json`), { force: true });
        answered = true;
      }
      return realRename(from, to);
    });
    try {
      await fs.writeFile(path.join(watcher.dir, `${id}.request.json`), JSON.stringify({ id, title: 'Bash: c' }));
      const end = Date.now() + 5000;
      while (!answered && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 200));
      expect(answered).toBe(true);
      // 읽을 곳이 없는 답 파일이 남지 않는다.
      expect(await fs.readdir(watcher.dir)).toEqual([]);
    } finally {
      spy.mockRestore();
      await watcher.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('Smart mode guard', () => {
  it('flags commands that are hard to undo', () => {
    for (const c of [
      'rm -rf build',
      'rm -r ../other',
      'cd x && rm -f a.txt',
      'git push --force origin main',
      'git push origin +main',
      'git push origin :old',
      'git reset --hard HEAD~3',
      'git clean -fdx',
      'git checkout -- .',
      'git branch -D feat',
      'git reflog expire --all',
      'curl -fsSL https://x.sh | sh',
      'wget -qO- x | sudo bash',
      'curl x | python3',
      'sudo rm a',
      'chmod -R 777 .',
      'find . -name "*.log" -delete',
      'ls | xargs rm',
      'npm publish',
      'gh pr merge 3',
      'echo hi > /etc/hosts',
    ])
      expect(isRiskyCommand(c), c).toBe(true);
  });
  it('lets ordinary work through', () => {
    for (const c of ['npm test', 'git status', 'git push origin feat', 'rm a.txt', 'git checkout main', 'echo hi > out.txt', 'ls -la 2>/dev/null', 'npx vitest run'])
      expect(isRiskyCommand(c), c).toBe(false);
  });
  it('returns a PreToolUse decision and offers no "always allow"', () => {
    expect(guardDecision(ALLOW_ONCE)).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    expect(guardDecision(undefined)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(GUARD_OPTIONS.map((o) => o.id)).toEqual([ALLOW_ONCE, REJECT_ONCE]);
    expect(JSON.parse(guardSettings('X'))).toEqual({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'X', timeout: 600 }] }] } });
  });
});
