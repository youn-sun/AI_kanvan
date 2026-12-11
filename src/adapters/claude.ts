// Claude Code 어댑터. `claude -p --output-format stream-json`과 Hook stdin JSON을 다룬다.

import { isEffort } from '../shared/chat';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentEventPayload } from '../core/runs';
import { pathExists } from '../storage/fsutil';
import { nonNegativeNumber, obj, parseJsonLine, splitVerification, str, totalTokens, type Adapter, type SessionInfo } from './types';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_ONLY_DISALLOWED = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
/** 리뷰어가 변경 내용을 볼 수 있도록 허용하는 읽기 전용 git 명령 */
const READ_ONLY_ALLOWED = ['Bash(git diff *)', 'Bash(git status)', 'Bash(git status *)', 'Bash(git log *)', 'Bash(git show *)'];
/**
 * 쓰기 모드에서 미리 허용하는 개발 명령. `-p`(headless)에는 승인할 사람이 없어서
 * acceptEdits만으로는 Bash가 모두 거부되고 타입체크·테스트를 못 돌린다.
 * 임의 명령이 아니라 package.json 표준 스크립트와 검사 도구만 연다. 더 필요하면 options.allowedTools(쉼표 구분)로 더한다.
 */
export const WRITE_ALLOWED = [
  ...READ_ONLY_ALLOWED,
  'Bash(npm test)',
  'Bash(npm test *)',
  'Bash(npm run test *)',
  'Bash(npm run typecheck)',
  'Bash(npm run typecheck *)',
  'Bash(npm run lint)',
  'Bash(npm run lint *)',
  'Bash(npm run build)',
  'Bash(npx vitest *)',
  'Bash(npx tsc *)',
  'Bash(npx eslint *)',
];

/** ~/.claude/projects/ 아래 폴더 이름: 영숫자 외 문자는 `-`로 바뀐다. */
export function claudeProjectDir(cwd: string, home = os.homedir()): string {
  return path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}

export const claudeAdapter: Adapter = {
  id: 'claude',
  binaries: ['claude'],
  capabilities: { run: true, stop: true, resume: true, sessions: true, hooks: true, readOnly: true },

  buildLaunch(opts) {
    const args = ['-p', opts.prompt, '--output-format', 'stream-json', '--verbose'];
    let presetSessionId: string | undefined;
    if (opts.resumeSessionId) {
      args.push('--resume', opts.resumeSessionId);
    } else if (opts.newSessionId) {
      args.push('--session-id', opts.newSessionId);
      presetSessionId = opts.newSessionId;
    }
    if (opts.readOnly) args.push('--disallowed-tools', ...READ_ONLY_DISALLOWED, '--allowed-tools', ...READ_ONLY_ALLOWED);
    else {
      const extra = (opts.options?.allowedTools ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      args.push('--permission-mode', opts.options?.permissionMode ?? 'acceptEdits', '--allowed-tools', ...WRITE_ALLOWED, ...extra);
    }
    for (const dir of opts.addDirs) args.push('--add-dir', dir);
    if (opts.options?.model) args.push('--model', opts.options.model);
    if (isEffort(opts.options?.effort)) args.push('--effort', opts.options.effort);
    if (opts.options?.settings) args.push('--settings', opts.options.settings);
    return { args, presetSessionId };
  },

  parseStreamLine(line) {
    const e = parseJsonLine(line);
    if (!e) return [];
    const sessionId = str(e.session_id);
    if (e.type === 'system' && e.subtype === 'init') return [{ type: 'run.started', sessionId }];
    if (e.type === 'assistant') {
      const content = obj(e.message).content;
      const files = (Array.isArray(content) ? content : [])
        .map(obj)
        .filter((c) => c.type === 'tool_use' && EDIT_TOOLS.has(String(c.name)))
        .map((c) => str(obj(c.input).file_path) ?? str(obj(c.input).notebook_path))
        .filter((f): f is string => !!f);
      return files.length ? [{ type: 'file.changed', sessionId, payload: { changes: files } }] : [];
    }
    if (e.type === 'result') {
      if (e.is_error) return [{ type: 'run.failed', sessionId, payload: { error: str(e.result) ?? str(e.subtype) ?? 'error' } }];
      // headless 실행에서 거부된 도구는 요청이 아니라 에이전트가 건너뛴 것이므로 상세 정보로만 남긴다.
      const denials = Array.isArray(e.permission_denials) ? e.permission_denials : [];
      const denied = [...new Set(denials.map((d) => str(obj(d).tool_name)).filter(Boolean))];
      const reason = denied.length ? `permission denied: ${denied.join(', ')}` : undefined;
      const usage = obj(e.usage);
      const turnTokens = totalTokens(usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens);
      // --resume의 total_cost_usd에는 이전 요청의 비용도 포함된다.
      const sessionCostUsd = nonNegativeNumber(e.total_cost_usd);
      const payload: AgentEventPayload = splitVerification(str(e.result));
      if (reason) payload.reason = reason;
      if (turnTokens !== undefined || sessionCostUsd !== undefined) payload.usage = { turnTokens, sessionCostUsd };
      return [{ type: 'response.completed', sessionId, payload }];
    }
    return [];
  },

  parseHook(input) {
    const e = obj(input);
    const sessionId = str(e.session_id);
    const base = { cwd: str(e.cwd), transcriptPath: str(e.transcript_path) };
    switch (e.hook_event_name) {
      case 'SessionStart':
        return [{ type: 'run.started', sessionId, payload: base }];
      case 'UserPromptSubmit':
        return [{ type: 'turn.started', sessionId, payload: { ...base, prompt: str(e.prompt) } }];
      case 'PostToolUse': {
        // 파일을 고치지 않는 도구(Read·Grep·Bash 등)도 작업 중이라는 신호다. 승인 뒤 읽기 도구를 쓰면 승인 대기가 풀린다.
        if (!EDIT_TOOLS.has(String(e.tool_name))) return [{ type: 'tool.used', sessionId, payload: base }];
        const file = str(obj(e.tool_input).file_path);
        return [{ type: 'file.changed', sessionId, payload: { ...base, changes: file ? [file] : [] } }];
      }
      case 'PermissionRequest':
        return [{ type: 'input.required', sessionId, payload: { ...base, reason: str(e.message) ?? str(e.tool_name) } }];
      case 'Notification': {
        // 알림은 종류가 여럿이다. 승인·질문 요청만 "승인 대기"로 보고, 응답 뒤 한동안 입력이 없을 때 오는
        // idle_prompt("waiting for your input") 등은 상태를 바꾸지 않는다(이미 Stop으로 쉬는 중이다).
        const kind = str(e.notification_type);
        const message = str(e.message) ?? '';
        const needsUser = kind ? kind === 'permission_prompt' || kind === 'elicitation_dialog' : /permission|approv/i.test(message);
        return needsUser ? [{ type: 'input.required', sessionId, payload: { ...base, reason: message || kind } }] : [];
      }
      case 'Stop':
        return [{ type: 'response.completed', sessionId, payload: { ...base, ...splitVerification(str(e.last_assistant_message)), idle: true } }];
      case 'StopFailure':
        return [{ type: 'run.failed', sessionId, payload: { ...base, error: str(e.error) ?? 'stop failure' } }];
      case 'SessionEnd':
        return [{ type: 'run.ended', sessionId, payload: base }];
      default:
        return [];
    }
  },

  async listSessions(cwd) {
    const dir = claudeProjectDir(cwd);
    let names: string[];
    try {
      names = (await fs.readdir(dir)).filter((n) => n.endsWith('.jsonl'));
    } catch {
      return [];
    }
    const sessions = await Promise.all(
      names.map(async (n): Promise<SessionInfo> => {
        const stat = await fs.stat(path.join(dir, n));
        return { id: n.slice(0, -'.jsonl'.length), updatedAt: stat.mtime.toISOString() };
      }),
    );
    return sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  },

  async transcriptPath(cwd, sessionId) {
    const file = path.join(claudeProjectDir(cwd), `${sessionId}.jsonl`);
    return (await pathExists(file)) ? file : undefined;
  },
};
