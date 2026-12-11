// 사용자가 도구에서 직접 시작한 세션의 이벤트를 받기 위한 Hook 설정 (E-8).
// 기존 설정은 유지하고, 이 확장 프로그램이 넣은 항목(AGENT_BOARD_HOOK=1)만 교체한다.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { ToolId } from '../core/types';
import { readTextIfExists, toJson, writeFileAtomic } from '../storage/fsutil';
import { PERMISSION_HOOK_TIMEOUT_SEC } from './permissionAsk';

export const HOOK_MARKER = 'AGENT_BOARD_HOOK=1';

const execFileAsync = promisify(execFile);

const CLAUDE_EVENTS: [string, string?][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  // 모든 도구 사용 뒤에 실행해 보드의 알림을 바로 전달한다 (E-12).
  ['PostToolUse'],
  ['Notification'],
  ['PermissionRequest'],
  ['Stop'],
  ['StopFailure'],
  ['SessionEnd'],
];
const CODEX_EVENTS: [string, string?][] = [
  ['SessionStart'],
  ['UserPromptSubmit'],
  ['PostToolUse'],
  ['PermissionRequest'],
  ['Stop'],
  ['Interrupt'],
  ['SessionEnd'],
];
const CURSOR_EVENTS = ['sessionStart', 'beforeSubmitPrompt', 'afterFileEdit', 'postToolUse', 'stop', 'sessionEnd'];

export const HOOK_FILES: Record<ToolId, string> = {
  claude: path.join('.claude', 'settings.local.json'),
  codex: path.join('.codex', 'hooks.json'),
  cursor: path.join('.cursor', 'hooks.json'),
};

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * node 실행 파일이 없으면 에디터 실행 파일을 node 모드로 쓴다.
 * native(9단계 Rust Hook)가 있으면 그것을 부르고, 사람의 답을 기다리는 경우에 쓸 node와 스크립트를 뒤에 넘긴다.
 */
export function hookCommand(nodePath: string, useElectron: boolean, hookScript: string, tool: ToolId, inbox: string, native?: string): string {
  const env = useElectron ? `${HOOK_MARKER} ELECTRON_RUN_AS_NODE=1` : HOOK_MARKER;
  if (native) return `${env} ${quote(native)} ${tool} ${quote(inbox)} ${quote(nodePath)} ${quote(hookScript)}`;
  return `${env} ${quote(nodePath)} ${quote(hookScript)} ${tool} ${quote(inbox)}`;
}

/** 이 기기용 Rust Hook 파일 이름. 지금은 macOS arm64만 만든다(그 밖은 Node Hook) */
export function nativeHookName(platform: string = process.platform, arch: string = process.arch): string | undefined {
  return platform === 'darwin' && arch === 'arm64' ? `agent-board-hook-${platform}-${arch}` : undefined;
}

/**
 * 확장에 들어 있는 Rust Hook(source)을 레포의 local/에 복사하고(확장 폴더는 버전마다 바뀐다), 실행되는지 확인한다.
 * 복사본이 이미 같으면 다시 쓰지 않는다. 바꿀 때는 새 파일로 쓰고 이름을 바꿔, 실행 중인 Hook이 반쯤 쓰인 파일을 보지 않게 한다.
 * 없거나 실행되지 않으면(다른 기기, 막힌 실행 등) undefined: Node Hook을 쓴다.
 */
export async function prepareNativeHook(source: string | undefined, localDir: string): Promise<string | undefined> {
  if (!source) return undefined;
  const dest = path.join(localDir, 'agent-board-hook');
  try {
    const next = await fs.readFile(source);
    const current = await fs.readFile(dest).catch(() => undefined);
    if (!current || !current.equals(next)) {
      await fs.mkdir(localDir, { recursive: true });
      const tmp = `${dest}.${process.pid}.tmp`;
      await fs.writeFile(tmp, next, { mode: 0o755 });
      await fs.rename(tmp, dest);
    }
    await execFileAsync(dest, ['--version'], { timeout: 5000 });
    return dest;
  } catch {
    return undefined;
  }
}

type Json = Record<string, unknown>;

async function readJson(file: string): Promise<Json> {
  const text = await readTextIfExists(file);
  if (!text?.trim()) return {};
  const v = JSON.parse(text) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${file} is not a JSON object`);
  return v as Json;
}

const isOurs = (h: unknown) => typeof (h as Json)?.command === 'string' && ((h as Json).command as string).includes(HOOK_MARKER);

/** 종료 시점 훅은 Codex가 3초로 줄이고 경고를 낸다. 우리 훅은 파일 하나만 쓰므로 처음부터 3초로 둔다. */
const SHORT_TIMEOUT_EVENTS = new Set(['SessionEnd', 'Interrupt']);

/** 권한 요청은 채팅에서 사람의 답을 기다리므로 길게 둔다(보드가 띄운 실행에서만 기다린다, permissionAsk). */
function hookTimeout(event: string): number {
  if (event === 'PermissionRequest') return PERMISSION_HOOK_TIMEOUT_SEC;
  return SHORT_TIMEOUT_EVENTS.has(event) ? 3 : 10;
}

/** Claude Code·Codex 형식: {"hooks": {"<Event>": [{"matcher", "hooks": [{"type": "command", "command"}]}]}} */
export function mergeMatcherHooks(config: Json, events: [string, string?][], command: string): Json {
  const hooks: Json = { ...((config.hooks as Json | undefined) ?? {}) };
  for (const [event, matcher] of events) {
    // 배열이 아닌 값은 사용자가 쓴 다른 형식일 수 있으니 건드리지 않는다(그 이벤트에는 설치하지 않는다).
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) continue;
    const groups = ((hooks[event] as Json[] | undefined) ?? [])
      .map((g) => {
        // 묶음(hooks 배열)이 아닌 항목은 우리 것만 빼고 그대로 둔다.
        if (!Array.isArray(g.hooks)) return isOurs(g) ? undefined : g;
        const inner = (g.hooks as unknown[]).filter((h) => !isOurs(h));
        return inner.length ? { ...g, hooks: inner } : undefined;
      })
      .filter((g): g is Json => !!g);
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: hookTimeout(event) }] });
    hooks[event] = groups;
  }
  return { ...config, hooks };
}

/** Cursor 형식: {"version": 1, "hooks": {"<event>": [{"command"}]}} */
export function mergeCursorHooks(config: Json, command: string): Json {
  const hooks: Json = { ...((config.hooks as Json | undefined) ?? {}) };
  for (const event of CURSOR_EVENTS) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) continue;
    const entries = ((hooks[event] as Json[] | undefined) ?? []).filter((h) => !isOurs(h));
    hooks[event] = [...entries, { command }];
  }
  return { version: 1, ...config, hooks };
}

/**
 * 훅을 설치한다. 설정 파일 내용이 바뀔 때만 다시 쓴다(매번 쓰면 도구가 설정 변경으로 보고 다시 읽거나,
 * Git 변경으로 잡히고, 사용자가 손댄 서식이 흔들린다).
 */
export async function installHooks(dir: string, tool: ToolId, command: string): Promise<string> {
  const file = path.join(dir, HOOK_FILES[tool]);
  const config = await readJson(file);
  const next =
    tool === 'cursor'
      ? mergeCursorHooks(config, command)
      : mergeMatcherHooks(config, tool === 'claude' ? CLAUDE_EVENTS : CODEX_EVENTS, command);
  await writeIfChanged(file, config, next);
  return file;
}

/** 우리 훅만 지운다. 다른 훅과 설정은 남긴다. 지울 것이 있었으면 true. */
export function removeOurHooks(config: Json): { next: Json; removed: boolean } {
  const hooks = config.hooks as Json | undefined;
  if (!hooks || typeof hooks !== 'object') return { next: config, removed: false };
  let removed = false;
  const nextHooks: Json = {};
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) {
      nextHooks[event] = list;
      continue;
    }
    const kept = (list as Json[])
      .map((entry) => {
        // Claude·Codex: 그룹 안의 hooks 배열 / Cursor: 항목 자체가 command
        if (Array.isArray(entry.hooks)) {
          const inner = (entry.hooks as unknown[]).filter((h) => !isOurs(h));
          if (inner.length !== entry.hooks.length) removed = true;
          return inner.length ? { ...entry, hooks: inner } : undefined;
        }
        if (isOurs(entry)) {
          removed = true;
          return undefined;
        }
        return entry;
      })
      .filter((e): e is Json => !!e);
    if (kept.length) nextHooks[event] = kept;
  }
  return { next: { ...config, hooks: nextHooks }, removed };
}

/** 훅 끄기: 이 도구의 설정 파일에서 우리 훅을 뺀다. 바뀐 것이 있으면 파일 경로를 돌려준다. */
export async function uninstallHooks(dir: string, tool: ToolId): Promise<string | undefined> {
  const file = path.join(dir, HOOK_FILES[tool]);
  const config = await readJson(file);
  const { next, removed } = removeOurHooks(config);
  if (!removed) return undefined;
  await writeIfChanged(file, config, next);
  return file;
}

async function writeIfChanged(file: string, before: Json, next: Json): Promise<void> {
  if (toJson(before) === toJson(next) && (await readTextIfExists(file)) !== undefined) return;
  await writeFileAtomic(file, toJson(next));
}

/** 이 Hook 파일(Claude 형식)에 설치된 보드의 Hook 명령. 없거나 읽지 못하면 undefined */
export async function boardHookCommand(file: string): Promise<string | undefined> {
  try {
    const entries = ((await readJson(file)).hooks as Json | undefined)?.PermissionRequest;
    for (const e of Array.isArray(entries) ? entries : []) {
      const h = ((e as Json)?.hooks as unknown[] | undefined)?.find(isOurs) as Json | undefined;
      if (h) return h.command as string;
    }
  } catch {
    // 아래로
  }
  return undefined;
}

/** 이 Hook 파일(Claude·Codex 형식)에 보드의 PermissionRequest Hook이 있는지. 읽지 못하면 false */
export async function hasBoardPermissionHook(file: string): Promise<boolean> {
  try {
    const entries = ((await readJson(file)).hooks as Json | undefined)?.PermissionRequest;
    return Array.isArray(entries) && entries.some((e) => Array.isArray((e as Json)?.hooks) && ((e as Json).hooks as unknown[]).some(isOurs));
  } catch {
    return false;
  }
}
