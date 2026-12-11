import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { CliAgent } from '../../src/orchestra/agents';

const FAKE = path.resolve('test/fixtures/fake-agent.mjs');

async function run(mode: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-retry-'));
  const state = path.join(dir, 'state');
  await fs.mkdir(state);
  await fs.writeFile(path.join(state, 'mode'), mode);
  process.env.FAKE_STATE = state;
  const agent = new CliAgent({ id: 'coder', label: 'claude', adapter: claudeAdapter, binary: FAKE, cwd: dir, readOnly: false, logDir: path.join(dir, 'logs'), sessionId: 'S1' });
  try {
    await agent.send('do it', { timeoutMs: 20_000 });
    return undefined;
  } catch (err) {
    return err as { noReset?: boolean; message: string };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('CliAgent failures', () => {
  it('marks a failure after the agent used tools so the chat does not run the request again', async () => {
    expect((await run('workfail'))?.noReset).toBe(true);
  });

  it('leaves early failures retryable (for example a missing session)', async () => {
    const err = await run('fail');
    expect(err).toBeDefined();
    expect(err?.noReset).toBeUndefined();
  });
});

describe('CliAgent stop', () => {
  async function stopAfterStart(mode: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cli-stop-'));
    const state = path.join(dir, 'state');
    await fs.mkdir(state);
    await fs.writeFile(path.join(state, 'mode'), mode);
    process.env.FAKE_STATE = state;
    const agent = new CliAgent({ id: 'coder', label: 'claude', adapter: claudeAdapter, binary: FAKE, cwd: dir, readOnly: false, logDir: path.join(dir, 'logs') });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 800);
    const started = Date.now();
    const err = await agent.send('do it', { timeoutMs: 60_000, signal: ctrl.signal }).catch((e: Error) => e);
    const pid = await fs.readFile(path.join(state, 'grandchild.pid'), 'utf8').catch(() => undefined);
    if (pid) process.kill(Number(pid), 'SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
    return { err, ms: Date.now() - started };
  }

  it('kills an agent that ignores SIGINT and SIGTERM', async () => {
    const { err, ms } = await stopAfterStart('stubborn');
    expect((err as Error).name).toBe('AbortedError');
    expect(ms).toBeLessThan(25_000);
  }, 30_000);

  it('stops waiting when a child process keeps the output open after the agent exits', async () => {
    const { err, ms } = await stopAfterStart('holdpipe');
    expect((err as Error).name).toBe('AbortedError');
    expect(ms).toBeLessThan(15_000);
  }, 30_000);
});
