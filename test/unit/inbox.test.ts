import { describe, expect, it } from 'vitest';
import { inboxTarget, inboxText, parseInbox } from '../../src/orchestra/inbox';

describe('chat inbox to sessions outside the chat', () => {
  it('reads inbox lines and leaves the rest for the chat agents', () => {
    const { directives, rest } = parseInbox('@claude inbox TASK-5: 테스트 다시 돌려 줘\n@codex 이건 채팅으로\n@커서 inbox task-2: check the diff');
    expect(directives).toEqual([
      { agent: 'claude', cardId: 'TASK-5', message: '테스트 다시 돌려 줘' },
      { agent: 'cursor', cardId: 'TASK-2', message: 'check the diff' },
    ]);
    expect(rest).toBe('@codex 이건 채팅으로');
  });

  it('ignores lines without a card ID, without text, or for @all', () => {
    expect(parseInbox('@claude inbox: hi').directives).toEqual([]);
    expect(parseInbox('@claude inbox TASK-5:').directives).toEqual([]);
    expect(parseInbox('@all inbox TASK-5: hi').directives).toEqual([]);
    expect(parseInbox('please @claude inbox TASK-5: hi').directives).toEqual([]);
  });

  it("sends only to that agent's session on that card", () => {
    const bindings = {
      'TASK-5': { implementer: { tool: 'codex' as const, sessionId: 'C1' }, reviewer: { tool: 'claude' as const, sessionId: 'R1' } },
    };
    expect(inboxTarget(bindings, { agent: 'claude', cardId: 'TASK-5', message: 'x' })).toEqual({ tool: 'claude', sessionId: 'R1' });
    expect(inboxTarget(bindings, { agent: 'codex', cardId: 'TASK-5', message: 'x' })?.sessionId).toBe('C1');
    expect(inboxTarget(bindings, { agent: 'cursor', cardId: 'TASK-5', message: 'x' })).toBeUndefined();
    expect(inboxTarget(bindings, { agent: 'claude', cardId: 'TASK-9', message: 'x' })).toBeUndefined();
    expect(inboxText({ agent: 'claude', cardId: 'TASK-5', message: 'hi' })).toContain('card TASK-5');
  });
});

describe('inbox delivery through the hook', () => {
  it('hands the message to the session once, at its next hook event', async () => {
    const { promises: fs } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const { RunStore } = await import('../../src/runner/runStore');
    const local = await fs.mkdtemp(path.join(os.tmpdir(), 'inbox-'));
    const store = new RunStore(local);
    const d = { agent: 'claude' as const, cardId: 'TASK-5', message: '테스트 다시 돌려 줘' };
    await store.pushOutbox('claude', 'S1', inboxText(d));
    const fire = () =>
      spawnSync(process.execPath, [path.resolve('dist/hook.js'), 'claude', path.join(local, 'inbox')], {
        input: JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'S1', tool_name: 'Bash' }),
        encoding: 'utf8',
      }).stdout;
    const first = JSON.parse(fire()) as { hookSpecificOutput: { additionalContext: string } };
    expect(first.hookSpecificOutput.additionalContext).toContain('테스트 다시 돌려 줘');
    expect(fire()).toBe('');
    await fs.rm(local, { recursive: true, force: true });
  });
});
