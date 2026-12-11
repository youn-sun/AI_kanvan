// 9단계: Rust Hook이 Node Hook(dist/hook.js)과 같은 일을 하는지 본다. 바이너리가 없으면(cargo 없는 기기) 동작 비교는 건너뛴다.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOOK_MARKER, hookCommand, nativeHookName, prepareNativeHook } from '../../src/runner/hookInstall';
import { outboxFile, takeOutboxSync } from '../../src/runner/outbox';
import { RunStore } from '../../src/runner/runStore';

const BIN = [path.resolve('native/hook/target/release/agent-board-hook'), path.resolve('bin', nativeHookName() ?? '-')].find((p) => existsSync(p));
const HOOK_JS = path.resolve('dist/hook.js');
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_BOARD_')));

let local: string;
let inbox: string;
beforeEach(async () => {
  local = await fs.mkdtemp(path.join(os.tmpdir(), 'native-hook-'));
  inbox = path.join(local, 'inbox');
});
afterEach(async () => {
  await fs.rm(local, { recursive: true, force: true });
});

describe('hook command', () => {
  it('calls the Rust hook with the Node hook behind it when there is one', () => {
    expect(hookCommand('/usr/bin/node', false, '/l/hook.js', 'claude', '/l/inbox', '/l/agent-board-hook')).toBe(
      `${HOOK_MARKER} '/l/agent-board-hook' claude '/l/inbox' '/usr/bin/node' '/l/hook.js'`,
    );
    expect(hookCommand('/usr/bin/node', false, '/l/hook.js', 'claude', '/l/inbox')).toBe(`${HOOK_MARKER} '/usr/bin/node' '/l/hook.js' claude '/l/inbox'`);
  });

  it('has a Rust hook only for macOS arm64 for now', () => {
    expect(nativeHookName('darwin', 'arm64')).toBe('agent-board-hook-darwin-arm64');
    expect(nativeHookName('darwin', 'x64')).toBeUndefined();
    expect(nativeHookName('linux', 'arm64')).toBeUndefined();
    expect(nativeHookName('win32', 'x64')).toBeUndefined();
  });

  it('uses the Node hook when the Rust hook is missing or does not run', async () => {
    expect(await prepareNativeHook(undefined, local)).toBeUndefined();
    expect(await prepareNativeHook(path.join(local, 'none'), local)).toBeUndefined();
    const junk = path.join(local, 'junk');
    await fs.writeFile(junk, 'not a program');
    expect(await prepareNativeHook(junk, local)).toBeUndefined();
  });

  it.skipIf(!BIN)('copies the Rust hook next to the board files and checks that it runs', async () => {
    const dest = await prepareNativeHook(BIN, local);
    expect(dest).toBe(path.join(local, 'agent-board-hook'));
    const stat = await fs.stat(dest!);
    expect(stat.mode & 0o111).not.toBe(0);
    // 같으면 다시 쓰지 않는다.
    expect(await prepareNativeHook(BIN, local)).toBe(dest);
    expect((await fs.stat(dest!)).mtimeMs).toBe(stat.mtimeMs);
  });
});

describe.skipIf(!BIN)('Rust hook does what the Node hook does', () => {
  const runNative = (tool: string, input: unknown, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(BIN!, [tool, inbox, process.execPath, HOOK_JS], { input: JSON.stringify(input), encoding: 'utf8', env: { ...CLEAN_ENV, ...env } });
  const runNode = (tool: string, input: unknown, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [HOOK_JS, tool, inbox], { input: JSON.stringify(input), encoding: 'utf8', env: { ...CLEAN_ENV, ...env } });
  const inboxFiles = async () => (await fs.readdir(inbox).catch(() => [] as string[])).filter((n) => n.endsWith('.json')).sort();
  const readEvent = async (name: string) => JSON.parse(await fs.readFile(path.join(inbox, name), 'utf8')) as Record<string, unknown>;

  it('records the event in the same shape and name as the Node hook', async () => {
    const input = { hook_event_name: 'Stop', session_id: 'S1', nested: { a: [1, '둘'] } };
    const env = { AGENT_BOARD_RUN_ID: 'R1', AGENT_BOARD_CARD_ID: 'TASK-1', AGENT_BOARD_INTERNAL: '1' };
    runNode('codex', input, env);
    runNative('codex', input, env);
    const [a, b] = await inboxFiles();
    expect(a).toMatch(/^\d{15}-\d+-[0-9a-f]{8}\.json$/);
    expect(b).toMatch(/^\d{15}-\d+-[0-9a-f]{8}\.json$/);
    // 이름의 밀리초와 고해상도 시각이 같은 시계라 Node 뒤에 쓴 Rust 이벤트가 뒤에 온다.
    const [msA, hrA] = a!.split('-');
    const [msB, hrB] = b!.split('-');
    expect(Number(msB)).toBeGreaterThanOrEqual(Number(msA));
    expect(BigInt(hrB!)).toBeGreaterThan(BigInt(hrA!));
    const [ea, eb] = [await readEvent(a!), await readEvent(b!)];
    expect(eb).toEqual({ ...ea, receivedAt: eb.receivedAt });
    expect(eb).toMatchObject({ tool: 'codex', runId: 'R1', cardId: 'TASK-1', internal: true, input });
    expect(new Date(eb.receivedAt as string).toISOString()).toBe(eb.receivedAt);
  });

  it('hands the outbox to the session once, in each tool format', async () => {
    const store = new RunStore(local);
    await store.pushOutbox('claude', 'S 1', '하나', 'm1');
    await store.pushOutbox('claude', 'S 1', '둘');
    const out = runNative('claude', { hook_event_name: 'PostToolUse', session_id: 'S 1' }).stdout;
    expect(JSON.parse(out)).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: '하나\n\n둘' } });
    expect(runNative('claude', { hook_event_name: 'PostToolUse', session_id: 'S 1' }).stdout).toBe('');
    // 가져간 메시지함 id를 남겨, 다시 맡은 창이 같은 메시지를 다시 쓰지 않는다.
    expect(existsSync(path.join(store.outboxDir, 'taken', 'm1'))).toBe(true);
    expect(await store.pushOutbox('claude', 'S 1', '하나', 'm1')).toBe(false);

    // 예전 형식(세션마다 파일 하나)도 가져간다.
    await fs.mkdir(store.outboxDir, { recursive: true });
    await fs.writeFile(outboxFile(store.outboxDir, 'codex', 'X'), JSON.stringify({ messages: ['옛것'] }));
    await store.pushOutbox('codex', 'X', '새것');
    expect(JSON.parse(runNative('codex', { hook_event_name: 'UserPromptSubmit', session_id: 'X' }).stdout).hookSpecificOutput.additionalContext).toBe('옛것\n\n새것');
    expect((await fs.readdir(store.outboxDir)).filter((n) => n !== 'taken')).toEqual([]);

    await store.pushOutbox('cursor', 'C1', '커서');
    expect(JSON.parse(runNative('cursor', { hook_event_name: 'postToolUse', conversation_id: 'C1' }).stdout)).toEqual({ additional_context: '커서' });
  });

  it('keeps the outbox for an event that cannot carry context', async () => {
    const store = new RunStore(local);
    await store.pushOutbox('claude', 'S1', '나중에');
    expect(runNative('claude', { hook_event_name: 'Stop', session_id: 'S1' }).stdout).toBe('');
    expect(takeOutboxSync(store.outboxDir, 'claude', 'S1')).toEqual(['나중에']);
    expect(await inboxFiles()).toHaveLength(1);
  });

  it('ignores input that is not JSON, and never fails the agent', async () => {
    const r = spawnSync(BIN!, ['claude', inbox, process.execPath, HOOK_JS], { input: 'nope', encoding: 'utf8', env: CLEAN_ENV });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await inboxFiles()).toEqual([]);
  });

  it('does not record PreToolUse, and stays quiet outside the guarded Smart runs', async () => {
    const pre = { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'Bash', tool_input: { command: 'rm -rf build' } };
    expect(runNative('claude', pre).stdout).toBe('');
    expect(await inboxFiles()).toEqual([]);
  });

  /** Rust Hook을 띄우고, 채팅 쪽이 하듯 요청 파일에 답을 쓴 뒤 출력을 받는다 */
  const askThroughChat = async (tool: string, input: unknown, env: NodeJS.ProcessEnv, optionId: string) => {
    const askDir = path.join(local, 'ask');
    const child = spawn(BIN!, [tool, inbox, process.execPath, HOOK_JS], { env: { ...CLEAN_ENV, AGENT_BOARD_ASK: askDir, ...env } });
    let stdout = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    const done = new Promise<void>((r) => child.on('close', () => r()));
    child.stdin.end(JSON.stringify(input));
    let request: string | undefined;
    for (let i = 0; i < 200 && !request; i++) {
      await new Promise((r) => setTimeout(r, 25));
      request = (await fs.readdir(askDir).catch(() => [] as string[])).find((n) => n.endsWith('.request.json'));
    }
    expect(request).toBeDefined();
    await fs.writeFile(path.join(askDir, request!.replace('.request.json', '.answer.json')), JSON.stringify({ optionId }));
    await done;
    return JSON.parse(stdout) as { hookSpecificOutput: Record<string, unknown> };
  };

  it('passes a permission request to the Node hook, which asks in the chat and records it once', async () => {
    const input = { hook_event_name: 'PermissionRequest', session_id: 'S1', tool_name: 'Bash', tool_input: { command: 'npm test' } };
    const out = await askThroughChat('claude', input, {}, 'allow_once');
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } });
    expect(await inboxFiles()).toHaveLength(1);
  });

  it('passes a risky command in a guarded Smart run to the Node hook, which asks in the chat', async () => {
    const input = { hook_event_name: 'PreToolUse', session_id: 'S1', tool_name: 'Bash', tool_input: { command: 'git push --force' } };
    const out = await askThroughChat('claude', input, { AGENT_BOARD_GUARD: '1' }, 'reject_once');
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(await inboxFiles()).toEqual([]);
  });
});
