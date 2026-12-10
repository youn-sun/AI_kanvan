// headless(`claude -p`) 실행의 권한 요청을 채팅에서 사람에게 묻는다.
// 보드가 띄운 실행에는 AGENT_BOARD_ASK=<폴더>를 넘긴다. PermissionRequest Hook이 그 폴더에 요청 파일을 쓰고 답 파일을 기다린다.
// 확장은 요청 파일을 보고 채팅에 버튼을 띄운 뒤 답 파일을 쓴다. Hook은 답을 Claude Code의 결정(JSON)으로 돌려준다.
// "항상 허용"은 Claude가 제안한 허용 규칙(없으면 이 호출 그대로)을 .claude/settings.local.json에 추가하게 한다(Claude Code가 직접 쓴다).
// Hook에서도 불러오므로 vscode와 node 밖의 모듈을 쓰지 않는다.

export const ASK_ENV = 'AGENT_BOARD_ASK';
/** Hook이 답을 기다리는 최대 시간. 설치하는 Hook의 timeout(PERMISSION_HOOK_TIMEOUT_SEC)보다 짧아야 한다 */
export const ASK_WAIT_MS = 9 * 60_000;
export const PERMISSION_HOOK_TIMEOUT_SEC = 600;

export const ALLOW_ONCE = 'allow_once';
export const ALLOW_ALWAYS = 'allow_always';
export const REJECT_ONCE = 'reject_once';

/** 채팅 버튼. 이름은 웹뷰가 kind로 번역한다 */
export const ASK_OPTIONS = [
  { id: ALLOW_ONCE, name: 'Allow once', kind: 'allow_once' },
  { id: ALLOW_ALWAYS, name: 'Always allow', kind: 'allow_always' },
  { id: REJECT_ONCE, name: 'Deny', kind: 'reject_once' },
];

/** 채팅에서 물을 수 있는 도구 */
export type AskTool = 'claude' | 'codex';

/**
 * 도구별 버튼. Codex의 PermissionRequest Hook은 허용·거부만 돌려줄 수 있고 규칙을 저장하게 할 수 없어
 * "항상 허용"을 빼고 이번만 허용·거부만 보인다.
 */
export function askOptions(tool: AskTool): typeof ASK_OPTIONS {
  return tool === 'codex' ? ASK_OPTIONS.filter((o) => o.id !== ALLOW_ALWAYS) : ASK_OPTIONS;
}

type Json = Record<string, unknown>;

export interface PermissionRule {
  toolName: string;
  ruleContent?: string;
}

export interface PermissionUpdate {
  type: string;
  behavior?: string;
  destination?: string;
  rules?: PermissionRule[];
  [key: string]: unknown;
}

const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const clip = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 버튼 위에 보일 한 줄. 예: "Bash: npm test", "Edit src/a.ts" */
export function permissionTitle(input: Json): string {
  const tool = str(input.tool_name) ?? 'tool';
  const ti = (input.tool_input ?? {}) as Json;
  // Codex는 명령을 배열로 줄 수도 있다.
  const command = str(ti.command) ?? (Array.isArray(ti.command) ? (ti.command as unknown[]).map(String).join(' ') || undefined : undefined);
  if (command) return clip(`${tool}: ${command}`);
  const file = str(ti.file_path) ?? str(ti.path) ?? str(ti.notebook_path);
  if (file) return clip(`${tool} ${file}`);
  const url = str(ti.url);
  if (url) return clip(`${tool} ${url}`);
  return tool;
}

/** "항상 허용"으로 추가할 규칙. Claude가 제안한 허용 규칙을 쓰고, 없으면 이 호출 그대로를 규칙으로 만든다(Bash에 명령이 없으면 만들지 않는다) */
export function alwaysAllowUpdates(input: Json): PermissionUpdate[] {
  const all = Array.isArray(input.permission_suggestions) ? (input.permission_suggestions as PermissionUpdate[]).filter((s) => s && typeof s === 'object') : [];
  const isAllowRule = (s: PermissionUpdate) => s.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length > 0;
  // 허용 규칙 밖의 제안(작업 폴더 추가 등)은 저장하지 않고 이번 세션에만 적용한다. 모드를 바꾸는 제안은 따르지 않는다.
  const sessionOnly = all.filter((s) => !isAllowRule(s) && s.type !== 'setMode').map((s) => ({ ...s, destination: 'session' }));
  const suggested = all.filter(isAllowRule);
  if (suggested.length) return [...suggested.map((s) => ({ ...s, destination: 'localSettings' })), ...sessionOnly];
  const tool = str(input.tool_name);
  if (!tool) return [];
  const ti = (input.tool_input ?? {}) as Json;
  // MCP 도구는 ruleContent를 붙이면 맞지 않는다. Bash는 명령 그대로만 허용한다(넓은 규칙은 사람이 직접 고친다).
  const content = tool.startsWith('mcp__') ? undefined : tool === 'Bash' ? str(ti.command) : undefined;
  if (tool === 'Bash' && !content) return sessionOnly;
  return [{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: tool, ...(content ? { ruleContent: content } : {}) }] }, ...sessionOnly];
}

/** 사람의 답(optionId, 없으면 답 없음)을 PermissionRequest Hook의 출력으로 바꾼다 */
export function permissionDecision(input: Json, optionId: string | undefined, tool: AskTool = 'claude'): Json {
  let decision: Json;
  // Codex는 허용·거부만 받는다(규칙 저장 필드를 붙이지 않는다). "항상 허용"이 와도 이번만 허용으로 돌려준다.
  if (optionId === ALLOW_ONCE || (tool === 'codex' && optionId === ALLOW_ALWAYS)) decision = { behavior: 'allow' };
  else if (optionId === ALLOW_ALWAYS) {
    const updates = alwaysAllowUpdates(input);
    decision = { behavior: 'allow', ...(updates.length ? { updatedPermissions: updates } : {}) };
  } else
    decision = {
      behavior: 'deny',
      message:
        optionId === REJECT_ONCE
          ? 'The user denied this request in the Agent Board chat. Do not retry it; continue without it or ask the user.'
          : 'Nobody answered this permission request in the Agent Board chat. Do not retry it; continue without it or ask the user.',
    };
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
}

/** 요청·답 파일 이름. 요청 하나에 하나씩 */
export const requestFile = (id: string) => `${id}.request.json`;
export const answerFile = (id: string) => `${id}.answer.json`;
export const REQUEST_SUFFIX = '.request.json';
