import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AbortedError, type PermissionRequest, type SendOptions } from '../../src/orchestra/agents';
import { CodexChatAgent } from '../../src/orchestra/codexChat';

const fixture = path.resolve('test/fixtures/fake-codex-chat.mjs');
const roots: string[] = [];

async function setup(saved = new Set<string>()) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-chat-'));
  roots.push(cwd);
  const create = (sessionId?: string) => new CodexChatAgent({
    binary: process.execPath,
    cwd,
    sessionId,
    approvals: { has: (key) => saved.has(key), add: async (key) => { saved.add(key); } },
    spawnServer: () => spawn(process.execPath, [fixture], { cwd, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  const turn = (request: object, onPermission?: SendOptions['onPermission'], sessionId?: string) =>
    create(sessionId).send(JSON.stringify(request), { timeoutMs: 3000, onPermission });
  return { cwd, create, turn, saved };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Codex chat approvals', () => {
  it('asks again after allow once and remembers an always approval for the same project, cwd and command', async () => {
    const { turn, cwd, saved } = await setup();
    const seen: PermissionRequest[] = [];
    const command = 'npm run typecheck';
    const once = await turn({ command }, async (req) => { seen.push(req); return 'allow_once'; });
    expect(once).toMatchObject({ text: 'ran command', sessionId: 'codex-thread', changes: ['src/a.ts'], usage: { sessionTokens: 12 } });
    expect(saved.size).toBe(0);
    expect(seen[0]?.title).toBe(`${command}\n${await fs.realpath(cwd)}`);
    await turn({ command }, async (req) => { seen.push(req); return 'codex_allow_in_project'; }, once.sessionId);
    expect(seen).toHaveLength(2);
    expect(saved.size).toBe(1);
    const reuse = await turn({ command }, async () => { throw new Error('should reuse approval'); }, once.sessionId);
    expect(reuse.text).toBe('ran command');

    await fs.mkdir(path.join(cwd, 'other'));
    const deny = async () => 'reject_once';
    expect((await turn({ command: command + ' -- --help' }, deny)).text).toBe('declined command');
    expect((await turn({ command, cwd: path.join(cwd, 'other') }, deny)).text).toBe('declined command');
    expect((await (await setup(saved)).turn({ command }, deny)).text).toBe('declined command');
  });

  it('marks in-workspace file changes as edits and leaves paths outside the workspace unmarked', async () => {
    const { turn } = await setup();
    const seen: PermissionRequest[] = [];
    const answer = async (req: PermissionRequest) => {
      seen.push(req);
      return 'allow_once' as const;
    };
    expect((await turn({ fileChange: 'src/a.ts' }, answer)).text).toBe('ran command');
    expect(seen[0]).toMatchObject({ kind: 'edit', title: 'File change' });
    seen.length = 0;
    expect((await turn({ fileChange: '/etc/passwd' }, answer)).text).toBe('ran command');
    expect(seen[0]?.kind).toBeUndefined();
  });

  it('denies without running the command, and scopes approval requests to the current thread', async () => {
    const { turn, saved } = await setup();
    const denied = await turn({ command: 'npm test' }, async () => 'reject_once');
    expect(denied).toMatchObject({ text: 'declined command', changes: [] });
    const foreign = await turn({ command: 'npm test', threadId: 'another-thread' }, async () => { throw new Error('wrong thread'); });
    expect(foreign).toMatchObject({ text: 'cancelled approval', changes: [] });
    expect(saved.size).toBe(0);
  });

  it('does not persist network or extra permissions or commands outside the project', async () => {
    const { turn, saved } = await setup();
    const answer = async (req: PermissionRequest) => {
      expect(req.options.map((o) => o.id)).toEqual(['allow_once', 'reject_once']);
      return 'codex_allow_in_project';
    };
    expect((await turn({ command: 'npm test', network: { host: 'example.test' } }, answer)).text).toBe('declined command');
    expect((await turn({ command: 'npm test', additionalPermissions: { fileSystem: { write: ['/somewhere'] } } }, answer)).text).toBe('declined command');
    expect((await turn({ command: 'npm test', cwd: os.tmpdir() }, answer)).text).toBe('declined command');
    expect(saved.size).toBe(0);
  });

  it('cancels a pending approval when a turn is stopped', async () => {
    const { create, saved } = await setup();
    const controller = new AbortController();
    let approvalCancelled = false;
    const turn = create().send(JSON.stringify({ command: 'npm test' }), {
      timeoutMs: 3000,
      signal: controller.signal,
      onPermission: (_req, signal) => new Promise((resolve) => {
        signal?.addEventListener('abort', () => { approvalCancelled = true; resolve(undefined); }, { once: true });
        controller.abort();
      }),
    });
    await expect(turn).rejects.toBeInstanceOf(AbortedError);
    expect(approvalCancelled).toBe(true);
    expect(saved.size).toBe(0);
  });
});
