import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dropOutbox, forgetTaken, outboxFile, takeOutboxSync, writeOutbox } from '../../src/runner/outbox';

let dir: string;
beforeEach(async () => {
  dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'outbox-')), 'outbox');
});
afterEach(async () => {
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

describe('outbox', () => {
  it('hands over messages in the order they were written, once', async () => {
    await writeOutbox(dir, 'claude', 'S1', '하나');
    await writeOutbox(dir, 'claude', 'S1', '둘');
    await writeOutbox(dir, 'claude', 'S2', '다른 세션');
    expect(takeOutboxSync(dir, 'claude', 'S1')).toEqual(['하나', '둘']);
    expect(takeOutboxSync(dir, 'claude', 'S1')).toEqual([]);
    expect(takeOutboxSync(dir, 'claude', 'S2')).toEqual(['다른 세션']);
  });

  it('never rewrites a message already waiting, so a hook taking it at the same moment cannot get it twice', async () => {
    await writeOutbox(dir, 'claude', 'S1', '하나');
    const [first] = await fs.readdir(dir);
    const before = await fs.readFile(path.join(dir, first!), 'utf8');
    await writeOutbox(dir, 'claude', 'S1', '둘');
    expect(await fs.readFile(path.join(dir, first!), 'utf8')).toBe(before);
  });

  it('does not mix sessions whose names share a beginning', async () => {
    await writeOutbox(dir, 'claude', 'a', 'A');
    await writeOutbox(dir, 'claude', 'a.b', 'AB');
    expect(takeOutboxSync(dir, 'claude', 'a')).toEqual(['A']);
    expect(takeOutboxSync(dir, 'claude', 'a.b')).toEqual(['AB']);
  });

  it('still reads the old one-file-per-session format first', async () => {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(outboxFile(dir, 'codex', 'S1'), JSON.stringify({ messages: ['옛것'] }));
    await writeOutbox(dir, 'codex', 'S1', '새것');
    expect(takeOutboxSync(dir, 'codex', 'S1')).toEqual(['옛것', '새것']);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('skips a message id that is still waiting or that a hook already took', async () => {
    expect(await writeOutbox(dir, 'claude', 'S1', 'm', 'id-1')).toBe(true);
    expect(await writeOutbox(dir, 'claude', 'S1', 'm', 'id-1')).toBe(false);
    expect(takeOutboxSync(dir, 'claude', 'S1')).toEqual(['m']);
    expect(await writeOutbox(dir, 'claude', 'S1', 'm', 'id-1')).toBe(false);
    expect(takeOutboxSync(dir, 'claude', 'S1')).toEqual([]);
    await expect(writeOutbox(dir, 'claude', 'S1', 'm', '../x')).rejects.toThrow();
  });

  it('forgets taken records that are no longer needed', async () => {
    await writeOutbox(dir, 'claude', 'S1', 'a', 'keep');
    await writeOutbox(dir, 'claude', 'S1', 'b', 'done');
    takeOutboxSync(dir, 'claude', 'S1');
    await forgetTaken(dir, async (id) => id === 'keep');
    expect(await fs.readdir(path.join(dir, 'taken'))).toEqual(['keep']);
  });

  it('pulls back what the session has not taken yet', async () => {
    await writeOutbox(dir, 'claude', 'S1', 'a');
    await writeOutbox(dir, 'claude', 'S1', 'b');
    await writeOutbox(dir, 'claude', 'S2', 'c');
    expect(await dropOutbox(dir, 'claude', 'S1')).toBe(2);
    expect(takeOutboxSync(dir, 'claude', 'S1')).toEqual([]);
    expect(takeOutboxSync(dir, 'claude', 'S2')).toEqual(['c']);
  });
});
