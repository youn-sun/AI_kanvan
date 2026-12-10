import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeAdapter } from '../../src/adapters/claude';
import { cardActivity } from '../../src/core/activity';
import { applyEvent, quietRuns, QUIET_LIMIT_MS, type AgentEvent, type RunRecord, type RunsState } from '../../src/core/runs';
import { HOOK_FILES, installHooks, mergeCursorHooks, mergeMatcherHooks, removeOurHooks, uninstallHooks } from '../../src/runner/hookInstall';

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const iso = (s: number) => new Date(T0 + s * 1000).toISOString();

function run(partial: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: '1', cardId: 'TASK-1', role: 'implementer', tool: 'claude', status: 'running', external: true, toolSessionId: 'S',
    startedAt: iso(0), inputVersions: {}, lastSeenAt: iso(0), lastSeq: {}, statusVersionAtStart: 0, ...partial,
  };
}
const ev = (type: AgentEvent['type'], seq: number, payload?: AgentEvent['payload']): AgentEvent => ({
  eventId: `e${seq}`, type, tool: 'claude', toolSessionId: 'S', source: 'hook', seq, occurredAt: iso(seq), ...(payload ? { payload } : {}),
});
const play = (state: RunsState, ...events: AgentEvent[]) => events.reduce((s, e) => applyEvent(s, e).state, state);

describe('run status rules', () => {
  const start: RunsState = { runs: [run()], seenEventIds: [] };

  it('separates "needs approval" (PermissionRequest) from "done, idle" (Stop)', () => {
    expect(play(start, ev('input.required', 1)).runs[0]!.status).toBe('input_required');
    expect(play(start, ev('response.completed', 1, { idle: true })).runs[0]!.status).toBe('idle');
    // 승인 뒤 다시 도구를 쓰면 작업 중, 끝나면 쉬는 중
    expect(play(start, ev('input.required', 1), ev('file.changed', 2), ev('response.completed', 3, { idle: true })).runs[0]!.status).toBe('idle');
    // 쉬는 중에 새 요청이 오면 다시 작업 중
    expect(play(start, ev('response.completed', 1, { idle: true }), ev('turn.started', 2)).runs[0]!.status).toBe('running');
  });

  it('ignores late events (seq) and revives "unknown" when the session speaks again', () => {
    const done = play(start, ev('response.completed', 5, { idle: true }));
    // 늦게 도착한 예전 이벤트는 상태를 되돌리지 않는다.
    expect(play(done, ev('turn.started', 3)).runs[0]!.status).toBe('idle');
    const unknown: RunsState = { runs: [run({ status: 'unknown' })], seenEventIds: [] };
    expect(play(unknown, ev('file.changed', 1)).runs[0]!.status).toBe('running');
    expect(play(unknown, ev('response.completed', 1, { idle: true })).runs[0]!.status).toBe('idle');
  });

  it('a late event from another source does not lift an approval wait set by a hook; leaving "unknown" clears its warning', () => {
    const waiting = play(start, ev('input.required', 1));
    const streamEdit: AgentEvent = { ...ev('file.changed', 2, { changes: ['a.ts'] }), eventId: 's2', source: 'stream' };
    expect(play(waiting, streamEdit).runs[0]!.status).toBe('input_required');
    // 같은 출처(훅)의 도구 사용은 승인 뒤 다시 일하는 것이다.
    expect(play(waiting, ev('file.changed', 2)).runs[0]!.status).toBe('running');
    const unknown: RunsState = { runs: [run({ status: 'unknown', statusDetail: '15분 동안 훅 이벤트가 없어요.' })], seenEventIds: [] };
    expect(play(unknown, ev('turn.started', 1)).runs[0]!.statusDetail).toBeUndefined();
  });

  it('a non-editing tool use (Read) after approval counts as working', () => {
    const parsed = claudeAdapter.parseHook({ hook_event_name: 'PostToolUse', session_id: 'S', tool_name: 'Read', tool_input: { file_path: 'a.ts' } });
    expect(parsed.map((e) => e.type)).toEqual(['tool.used']);
    const waiting = play(start, ev('input.required', 1));
    expect(play(waiting, ev('tool.used', 2)).runs[0]!.status).toBe('running');
  });

  it('a Stop that arrives after a board-launched process exited ends the run instead of leaving it idle', () => {
    const board: RunsState = { runs: [run({ external: false, status: 'input_required', process: undefined })], seenEventIds: [] };
    const after = applyEvent(board, ev('response.completed', 1, { idle: true }));
    expect(after.state.runs[0]!.status).toBe('ended');
    expect(after.effects.some((e) => e.kind === 'runFinished')).toBe(true);
    // 프로세스가 살아 있으면 쉬는 중이다(다음 요청을 받을 수 있다).
    const alive: RunsState = { runs: [run({ external: false, process: { pid: 1, startedAt: iso(0) } })], seenEventIds: [] };
    expect(play(alive, ev('response.completed', 1, { idle: true })).runs[0]!.status).toBe('idle');
  });

  it('Claude notifications: only permission/question prompts mean "needs approval"', () => {
    const parse = (input: Record<string, unknown>) => claudeAdapter.parseHook({ hook_event_name: 'Notification', session_id: 'S', ...input }).map((e) => e.type);
    expect(parse({ notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })).toEqual(['input.required']);
    expect(parse({ notification_type: 'elicitation_dialog' })).toEqual(['input.required']);
    expect(parse({ notification_type: 'idle_prompt', message: 'Claude is waiting for your input' })).toEqual([]);
    expect(parse({ notification_type: 'auth_success' })).toEqual([]);
    // 종류가 없는 예전 형식은 문구로 판단한다.
    expect(parse({ message: 'Claude needs your permission to use Edit' })).toEqual(['input.required']);
    expect(parse({ message: 'Claude is waiting for your input' })).toEqual([]);
  });

  it('quietRuns finds running sessions with no events for the limit, except live board processes', () => {
    const state: RunsState = {
      runs: [
        run({ runId: 'quiet', lastSeenAt: iso(0) }),
        run({ runId: 'fresh', lastSeenAt: iso(QUIET_LIMIT_MS / 1000) }),
        run({ runId: 'alive', lastSeenAt: iso(0) }),
        run({ runId: 'idle', status: 'idle', lastSeenAt: iso(0) }),
      ],
      seenEventIds: [],
    };
    const now = T0 + QUIET_LIMIT_MS + 60_000;
    expect(quietRuns(state, now, (r) => r.runId === 'alive').map((r) => r.runId)).toEqual(['quiet']);
  });

  it('an idle run that was not opened yet shows as unread ("done, not seen")', () => {
    const idle = run({ status: 'idle', lastSeenAt: iso(10) });
    expect(cardActivity([idle], undefined, () => undefined)?.unread).toBe(true);
    expect(cardActivity([idle], iso(20), () => undefined)?.unread).toBe(false);
    expect(cardActivity([run({ status: 'input_required', lastSeenAt: iso(10) })], undefined, () => undefined)?.unread).toBe(false);
  });
});

describe('hook install', () => {
  const ours = "AGENT_BOARD_HOOK=1 '/usr/bin/node' '/x/hook.js' claude '/x/inbox'";

  it('does not rewrite the settings file when nothing changed', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hooks-'));
    const file = await installHooks(dir, 'claude', ours);
    const first = await fs.stat(file);
    await new Promise((r) => setTimeout(r, 20));
    await installHooks(dir, 'claude', ours);
    expect((await fs.stat(file)).mtimeMs).toBe(first.mtimeMs);
  });

  it('installing keeps commands that are not in a group and event values that are not arrays', () => {
    const config = {
      hooks: {
        Stop: [{ type: 'command', command: 'echo flat' }, { hooks: [{ type: 'command', command: 'echo grouped' }] }],
        PostToolUse: 'custom-value',
      },
    };
    const next = mergeMatcherHooks(config, [['Stop'], ['PostToolUse']], ours) as { hooks: Record<string, unknown> };
    expect(next.hooks.Stop).toEqual([
      { type: 'command', command: 'echo flat' },
      { hooks: [{ type: 'command', command: 'echo grouped' }] },
      { hooks: [{ type: 'command', command: ours, timeout: 10 }] },
    ]);
    expect(next.hooks.PostToolUse).toBe('custom-value');
    const cursor = mergeCursorHooks({ hooks: { stop: 'x', sessionStart: [{ command: 'mine' }] } }, ours) as { hooks: Record<string, unknown> };
    expect(cursor.hooks.stop).toBe('x');
    expect(cursor.hooks.sessionStart).toEqual([{ command: 'mine' }, { command: ours }]);
  });

  it('turning hooks off removes only ours and keeps other hooks and settings', async () => {
    const config = {
      permissions: { allow: ['Bash(ls)'] },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }, { type: 'command', command: ours }] }],
        PostToolUse: [{ hooks: [{ type: 'command', command: ours }] }],
      },
    };
    const { next, removed } = removeOurHooks(config);
    expect(removed).toBe(true);
    expect(next).toEqual({ permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } });

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hooks-'));
    await installHooks(dir, 'cursor', ours);
    expect(await uninstallHooks(dir, 'cursor')).toBe(path.join(dir, HOOK_FILES.cursor));
    expect(await fs.readFile(path.join(dir, HOOK_FILES.cursor), 'utf8')).not.toContain('AGENT_BOARD_HOOK');
    // 지울 것이 없으면 아무것도 하지 않는다.
    expect(await uninstallHooks(dir, 'cursor')).toBeUndefined();
  });
});
