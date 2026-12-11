// 보드 설정, canvas, 훅 설치. (runService.test.ts에서 나눔)

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RunService } from '../../src/runner/runService';
import { RunStore } from '../../src/runner/runStore';
import { stub } from '../stubs/vscode';
import { repo, board, service, waitFor, runsOf, newCard } from './runServiceHarness';

describe('board settings in runs (TASK-2)', () => {
  it('refuses to run a tool that is turned off (DS-16)', async () => {
    const card = await newCard({ implementer: 'claude' });
    board.enabled = ['codex'];
    await service.startRun(card.id, 'implementer', { resume: false });
    expect(await runsOf(card.id)).toEqual([]);
    expect(stub.messages.some((m) => m.text.includes('turned off'))).toBe(true);
  });

  it('lists sessions linked to a card with their latest status (DS-9)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    const run = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    expect(service.cardSessions(card.id)).toEqual([{ tool: 'claude', sessionId: run.toolSessionId, status: 'ended', at: run.lastSeenAt }]);
  });
});

describe('canvas support (TASK-3)', () => {
  it('notifies the implementer session and finds transcripts by session (CA-3, CV-6)', async () => {
    const card = await newCard({ implementer: 'claude' });
    expect(await service.notifyImplementer(card.id, 'broken')).toBe(false);
    await service.startRun(card.id, 'implementer', { resume: false });
    const run = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    expect(await service.notifyImplementer(card.id, 'broken canvas')).toBe(true);
    const outbox = JSON.parse(await fs.readFile(path.join(repo.localDir, 'outbox', `claude-${run.toolSessionId}.json`), 'utf8'));
    expect(outbox.messages).toEqual(['broken canvas']);
    expect(service.transcriptForSession(run.toolSessionId!)).toBe(run.transcriptPath);
  });

  it('resumes the implementer session for canvas requests (CA-2)', async () => {
    const card = await newCard({ implementer: 'claude' });
    await service.startRun(card.id, 'implementer', { resume: false });
    const first = await waitFor(async () => (await runsOf(card.id)).find((r) => r.status === 'ended' && r.diff !== undefined));
    await service.startImplementer(card.id, () => 'write the canvas');
    const second = await waitFor(async () => (await runsOf(card.id)).find((r) => r.runId === '2' && r.status === 'ended' && r.diff !== undefined));
    expect(second.toolSessionId).toBe(first.toolSessionId);
    expect(await fs.readFile(path.join(repo.localDir, 'runs', card.id, '2.prompt.md'), 'utf8')).toBe('write the canvas');
  });
});

describe('hook installation', () => {
  it('installs hooks that point to a stable copy of the hook script', async () => {
    const svc = new RunService(board, new RunStore(repo.localDir), path.resolve('dist/hook.js'), () => ({}));
    await svc.init();
    expect(svc.hooksInstalled()).toBe(false);
    stub.answers = [[{ id: 'claude' }, { id: 'cursor' }]];
    await svc.installHooksCommand();
    expect(svc.hooksInstalled()).toBe(true);
    const stable = path.join(repo.localDir, 'hook.js');
    expect(await fs.readFile(stable, 'utf8')).toBe(await fs.readFile(path.resolve('dist/hook.js'), 'utf8'));
    expect(await fs.readFile(path.join(repo.root, '.claude/settings.local.json'), 'utf8')).toContain(stable);
    expect(await fs.readFile(path.join(repo.root, '.cursor/hooks.json'), 'utf8')).toContain('postToolUse');
    expect(await fs.readFile(path.join(repo.root, '.git/info/exclude'), 'utf8')).toMatch(/^\/\.cursor\/hooks\.json$/m);
    svc.dispose();
  });
});
