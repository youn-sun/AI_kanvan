// Claude Code·Codex·Cursor 공용 채팅방의 데이터 형식과 @멘션 규칙. 확장과 웹뷰가 함께 쓴다.

import { TOOL_IDS, type ToolId } from '../core/types';
import type { AgentUsage } from '../core/runs';
import type { Locale } from './i18n';

export type ChatAgentId = ToolId;
export type MessageStatus = 'queued' | 'running' | 'done' | 'error' | 'stopped';

export interface ChatMessage {
  id: string;
  at: string;
  from: 'user' | ChatAgentId;
  text: string;
  /** 사용자 메시지: 받은 에이전트. 에이전트 메시지: 이 답을 넘겨받은 에이전트(핸드오프) */
  to?: ChatAgentId[];
  /** 에이전트 메시지: 이 답을 만든 요청(사용자 메시지 또는 핸드오프한 에이전트의 답) */
  replyTo?: string;
  /** 에이전트 메시지: 이 대화 흐름을 시작한 사용자 메시지. 핸드오프 허용 범위를 정한다 */
  root?: string;
  /** 에이전트 메시지: 사용자 요청에서 몇 번 넘겨받은 답인지. 0이면 사용자가 직접 부른 답 */
  depth?: number;
  /** 에이전트 메시지: 답에서 넘기려 했지만 멈춘 에이전트(시간 예산 초과·같은 답 반복). "계속"으로 이어 간다 */
  handoffBlocked?: ChatAgentId[];
  /** 에이전트 메시지: 이 답이 고치기 전 작업 트리(git tree 해시). 되돌리기에 쓴다. rewoundAt은 되돌린 시각 */
  checkpoint?: { tree: string; rewoundAt?: string };
  /** 에이전트 메시지: 실시간 리뷰. replyTo는 리뷰한 작성 중인 답이다 */
  live?: {
    of: ChatAgentId;
    files: string[];
    delivered: boolean;
    /** 넣었지만 작성자 Hook이 가져가지 않았다 (Hook 미동작) */
    missed?: boolean;
    /** 작업 도중에는 넣을 수 없는 세션이라(예: Cursor ACP) 작성자의 다음 요청에 전해진다 */
    nextTurn?: boolean;
  };
  status?: MessageStatus;
  /** 진행 중 마지막 활동 (예: "$ npm test") */
  activity?: string;
  /**
   * 6단계: 에이전트 worktree의 변경을 저장소에 반영하지 못하고 멈춤(저장소의 같은 파일이 그사이 바뀜).
   * 사람이 덮어써서 적용하거나 버린다. base·tree는 git tree 해시다
   */
  worktreeApply?: { base: string; tree: string; files: string[]; conflicts: string[] };
  /** 8단계: 이 메시지의 메시지함 줄(`@claude inbox TASK-3: …`)과 전달 상태. 채팅 밖 세션의 Hook outbox로 간다 */
  mail?: { to: ChatAgentId; card: string; text: string; status: 'pending' | 'delivered' | 'failed'; role?: string; error?: string }[];
  /** 에이전트가 도구 실행 권한을 묻는 중(ACP). 채팅에서 선택지로 답한다 */
  permission?: {
    id: string;
    title: string;
    options: { id: string; name: string; kind: string }[];
    kind?: string;
    /** 작업 폴더 밖을 건드리는 요청 */
    outside?: boolean;
    /** Smart 모드 보호가 붙잡은 위험한 명령 */
    risky?: boolean;
    /** 이 뒤에 기다리는 요청 수 */
    more?: number;
  };
  /** 고친 파일 */
  changes?: string[];
  error?: string;
  endedAt?: string;
  /** 에이전트 메시지: 답한 모델. 비어 있으면 CLI 기본 모델 */
  model?: string;
  /** 에이전트 메시지: Plan 모드(읽기 전용)에서 쓴 답. ran은 "이 계획대로 실행"을 누른 시각 */
  plan?: { ran?: string };
  usage?: AgentUsage;
}

export interface ChatState {
  messages: ChatMessage[];
  /** 에이전트별 CLI 세션 ID */
  sessions: Partial<Record<ChatAgentId, string>>;
  /** 에이전트별로 이미 전달한 메시지 ID. 이 밖의 메시지를 다음 요청에 붙인다. */
  delivered: Partial<Record<ChatAgentId, string[]>>;
  /** 파일 수정 허용 */
  allowEdits: boolean;
  /** 에이전트의 권한 요청을 어디까지 묻지 않고 허용할지. 없으면 edits(파일 읽기·수정은 자동, 명령은 묻는다) */
  approvalMode?: ApprovalMode;
  /** 멘션이 없을 때 받을 에이전트 */
  selected: ChatAgentId;
  /** 채팅에서 고른 에이전트별 모델. 빈 문자열은 CLI 기본값, 없으면 설정 파일의 값을 쓴다. */
  models?: Partial<Record<ChatAgentId, string>>;
  /** 채팅에서 고른 에이전트별 생각 깊이(에포트). 없으면 CLI·모델 기본값 */
  efforts?: Partial<Record<ChatAgentId, Effort>>;
  /** 여러 에이전트에게 보낸 요청을 동시에 처리한다. 끄면 앞 에이전트의 답을 다음 에이전트가 보도록 차례로 처리한다. 기본값 true */
  parallel?: boolean;
  /** 실시간 리뷰: 에이전트가 코드를 고치는 동안 다른 에이전트가 diff를 보고 피드백한다. 기본값 false */
  liveReview?: boolean;
  /** 실시간 리뷰어. 작성자와 같으면 다른 에이전트가 맡는다 */
  reviewer?: ChatAgentId;
  /**
   * 자동 넘김 체인(사용자 요청)별 기록. 창을 다시 열어도 유지한다.
   * seen: 끝난 넘김의 "상대@수정본" — 같은 수정본을 같은 상대에게 다시 보내지 않는다.
   * started: [계속]으로 다시 시작한 시각(ms). 없으면 사용자 메시지 시각.
   */
  handoffs?: Record<string, { seen: string[]; started?: number }>;
}

/** 고를 수 있는 모델 하나. id가 빈 문자열이면 CLI 기본값이다. */
export interface ChatModelOption {
  id: string;
  label: string;
  /** 계열(예: Opus). 있으면 모델 메뉴에서 계열 한 줄로 묶는다 */
  family?: string;
  /** 계열 안의 버전(예: 5.5). 없으면 그 계열의 최신을 가리키는 별칭이다 */
  version?: string;
  /** 이 모델이 받는 생각 깊이(Codex 목록에 있으면). 없으면 에이전트 기본 목록 */
  efforts?: Effort[];
}

/** 생각 깊이(에포트). CLI마다 받는 범위가 다르다 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const isEffort = (v: unknown): v is Effort => typeof v === 'string' && (EFFORTS as string[]).includes(v);

/** 에이전트가 받는 생각 깊이. Codex는 모델 목록의 값을 쓰고, Cursor는 모든 모델에 공통인 세 단계만 연다 */
/**
 * 고른 모델이 지금 목록에 없는가. Codex만 본다: 목록이 계정에서 쓸 수 있는 모델 전부라서,
 * 로그인을 바꾸면 예전에 고른 모델이 사라진다. Claude는 별칭, Cursor는 이름에 설정이 붙어 목록과 어긋날 수 있다.
 */
export function modelMissing(info: { id: ChatAgentId; model?: string; models: ChatModelOption[] } | undefined): boolean {
  return !!info && info.id === 'codex' && !!info.model && info.models.length > 0 && !info.models.some((m) => m.id === info.model);
}

/** 계정에서 쓸 수 없는 모델이라는 오류인가 (Codex: "The 'x' model is not supported when using Codex with a ChatGPT account.") */
export function isUnsupportedModelError(message: string): boolean {
  return /model\b[^\n]*\bnot supported\b|unsupported model|model[^\n]*does not exist/i.test(message);
}

export function effortLevels(agent: ChatAgentId, model: ChatModelOption | undefined): Effort[] {
  if (agent === 'cursor') return ['low', 'medium', 'high'];
  if (agent === 'codex') return model?.efforts?.length ? model.efforts : ['low', 'medium', 'high', 'xhigh'];
  return EFFORTS;
}

export const AGENT_NAMES: Record<ChatAgentId, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' };

/** @멘션 이름 → 에이전트. 흔한 오타와 별칭도 받는다. */
const ALIASES: Record<string, ChatAgentId[]> = {
  claude: ['claude'],
  cladue: ['claude'],
  claud: ['claude'],
  cc: ['claude'],
  클로드: ['claude'],
  codex: ['codex'],
  gpt: ['codex'],
  코덱스: ['codex'],
  cursor: ['cursor'],
  커서: ['cursor'],
  all: [...TOOL_IDS],
  모두: [...TOOL_IDS],
};

export const MENTIONS = Object.keys(ALIASES);

/** 별칭 그대로이거나, 별칭 뒤에 한글 조사가 붙은 경우(@claude한테, @gpt랑) */
export function resolveAlias(word: string): ChatAgentId[] {
  if (ALIASES[word]) return ALIASES[word];
  const alias = MENTIONS.filter((a) => word.startsWith(a) && /^[\p{Script=Hangul}]+$/u.test(word.slice(a.length))).sort((a, b) => b.length - a.length)[0];
  return alias ? ALIASES[alias]! : [];
}

/**
 * 본문의 @멘션을 나온 순서대로 읽는다. 이메일 주소 같은 a@b, 경로 안의 `src/@codex.md`,
 * 인라인 코드(`…`) 안의 글자는 멘션이 아니다(첨부한 파일 이름이 받는 에이전트를 바꾸지 않게).
 */
export function parseMentions(text: string): ChatAgentId[] {
  const out: ChatAgentId[] = [];
  const prose = text.replace(/`[^`\n]*`/g, ' ');
  for (const m of prose.matchAll(/(^|[^\w@/\\.])@([\p{L}\p{N}_-]+)/gu)) {
    for (const id of resolveAlias(m[2]!.toLowerCase())) if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** 본문에 이름으로 나온 에이전트(@ 없이 "Codex 한테", "코덱스랑"도). 오타 별칭·cc·all은 뺀다. */
const NAMED: [RegExp, ChatAgentId][] = [
  [/(^|[^\p{L}\p{N}_@])(claude|클로드)(?![A-Za-z0-9_])/iu, 'claude'],
  [/(^|[^\p{L}\p{N}_@])(codex|gpt|코덱스)(?![A-Za-z0-9_])/iu, 'codex'],
  [/(^|[^\p{L}\p{N}_@])(cursor|커서)(?![A-Za-z0-9_])/iu, 'cursor'],
];

export function namedAgents(text: string): ChatAgentId[] {
  const out = new Set(parseMentions(text));
  for (const [re, id] of NAMED) if (re.test(text)) out.add(id);
  return TOOL_IDS.filter((id) => out.has(id));
}

/** 에이전트 답에서 다른 에이전트에게 넘기는 @멘션. 코드 블록·인라인 코드·인용 안의 멘션은 넘기지 않는다. */
export function handoffMentions(text: string): ChatAgentId[] {
  const prose = text
    .replace(/```[\s\S]*?(```|$)/g, '')
    .replace(/`[^`\n]*`/g, '')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n');
  return parseMentions(prose);
}


/** 채팅 웹뷰 → 확장 */
export type ChatToExtension =
  | { type: 'ready' }
  | { type: 'send'; text: string; agent: ChatAgentId }
  | { type: 'select'; agent: ChatAgentId }
  | { type: 'allowEdits'; on: boolean }
  | { type: 'approvalMode'; mode: ApprovalMode }
  /** 모드 메뉴(파일 수정 허용과 승인 모드를 함께 바꾼다) */
  | { type: 'chatMode'; mode: ChatMode }
  | { type: 'runPlan'; id: string }
  | { type: 'parallel'; on: boolean }
  | { type: 'liveReview'; on: boolean; reviewer?: ChatAgentId }
  | { type: 'stop'; id?: string }
  | { type: 'clear' }
  | { type: 'openFile'; path: string }
  | { type: 'openChatDiff'; id: string; path: string }
  | { type: 'model'; agent: ChatAgentId; model: string }
  /** 생각 깊이. 빈 문자열은 기본값 */
  | { type: 'effort'; agent: ChatAgentId; effort: Effort | '' }
  /** 목록에 없는 모델 이름을 입력받는다 */
  | { type: 'customModel'; agent: ChatAgentId }
  /** 그 에이전트의 채팅 세션을 터미널의 CLI로 이어 연다 */
  | { type: 'openTerminal'; agent: ChatAgentId }
  /** 답(id)이 묻는 권한 요청(permissionId)에 고른 선택지로 답한다. optionId가 없으면 취소 */
  | { type: 'answerPermission'; id: string; permissionId: string; optionId?: string }
  /** 멈춘 worktree 반영을 정한다: 덮어써서 적용하거나 버린다 */
  | { type: 'resolveWorktree'; id: string; action: 'apply' | 'discard' }
  /** 마지막으로 보던 편집기의 파일·선택 영역을 입력창에 참조로 넣는다 */
  | { type: 'attachEditor' }
  /** 📎 버튼. 편집기 없이 Finder에서 파일·폴더를 고른다 */
  | { type: 'pickFiles' }
  /** 붙여넣기·끌어다 놓은 이미지. data는 base64(접두어 없이). 저장 뒤 입력창에 ![name](경로)를 넣는다 */
  | { type: 'attachImage'; name: string; mime: string; data: string }
  /** 파일 대화상자로 이미지를 고른다 */
  /** 멈춘 자동 넘김을 이어 간다(체인을 새로 시작한다) */
  | { type: 'continueHandoff'; id: string }
  /** 지금 창은 그대로 두고 새 채팅 창을 연다 */
  | { type: 'newChat' }
  /** 이 답이 고치기 전 상태로 작업 트리를 되돌린다(확인 창을 거친다) */
  | { type: 'rewind'; id: string }
  /** 웹뷰 붙여넣기에 글자도 파일도 없을 때: 확장이 OS 클립보드의 이미지(스크린샷)를 직접 읽어 첨부한다 */
  | { type: 'pasteClipboardImage' }
  /** 진단: 웹뷰 로드·오류를 확장 로그에 남긴다 */
  | { type: 'diag'; message: string };

export interface ChatAgentInfo {
  id: ChatAgentId;
  installed: boolean;
  /** 지금 쓰는 모델. 없으면 CLI 기본값 */
  model?: string;
  /** 고른 생각 깊이. 없으면 기본값 */
  effort?: Effort;
  /** 고를 수 있는 모델 */
  models: ChatModelOption[];
}

/** 확장 → 채팅 웹뷰 */
export type ChatToWebview =
  | {
      type: 'state';
      state: ChatState;
      agents: ChatAgentInfo[];
      locale: Locale;
      cwd: string;
      /** 작업 폴더의 웹뷰 URI. 첨부 이미지 미리보기에 `${imageBase}/${경로}`로 쓴다 */
      imageBase?: string;
    }
  /** 입력창 커서 위치에 글을 넣는다 (편집기 선택 영역 참조 등) */
  | { type: 'insert'; text: string };

/** 채팅 첨부 이미지를 저장하는 폴더 (작업 폴더 기준) */
export const CHAT_IMAGE_DIR = '.agent-board/local/chat/images';
export const IMAGE_MIMES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
/** 첨부 한 장의 최대 크기 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** 파일 이름과 브라우저의 MIME 지정이 실제 파일과 일치하는지 검사한다. */
export function imageExtension(bytes: Uint8Array): string | undefined {
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (header.startsWith('\xff\xd8\xff')) return 'jpg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'webp';
  return undefined;
}

/** 본문의 Markdown 이미지 `![alt](path)` 중 채팅 첨부 폴더의 것. 나온 순서대로. */
export function chatImages(text: string): { alt: string; path: string }[] {
  const out: { alt: string; path: string }[] = [];
  for (const m of text.matchAll(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g)) {
    const p = m[2]!;
    const prefix = `${CHAT_IMAGE_DIR}/`;
    if (p.startsWith(prefix) && /^[\w-]+\.(?:png|jpe?g|gif|webp)$/i.test(p.slice(prefix.length))) {
      out.push({ alt: m[1]!, path: p });
    }
  }
  return out;
}

/** 편집기 위치를 채팅 참조로 만든다. 예: `src/a.ts#L10-20`. 선택이 없으면 파일만. 공백이 있으면 백틱으로 감싼다. */
export function editorReference(relPath: string, startLine?: number, endLine?: number): string {
  const p = relPath.split('\\').join('/');
  const range = startLine === undefined ? '' : endLine === undefined || endLine === startLine ? `#L${startLine}` : `#L${startLine}-${endLine}`;
  const ref = `${p}${range}`;
  // 공백이나 @가 있으면 백틱으로 감싼다. @codex.md 같은 이름이 멘션으로 읽히지 않게 한다.
  return /[\s@`]/.test(ref) ? `\`${ref.replace(/`/g, '')}\`` : ref;
}

/** 승인을 기다리는 답은 맨 아래로 옮긴다(나머지는 원래 순서). 답하면 permission이 사라져 원래 자리로 돌아간다 */
export function orderForPermissions(messages: ChatMessage[]): { m: ChatMessage; pinned: boolean }[] {
  return [...messages.filter((m) => !m.permission).map((m) => ({ m, pinned: false })), ...messages.filter((m) => m.permission).map((m) => ({ m, pinned: true }))];
}

/**
 * 권한 요청 승인 모드: 모두 묻기 · 파일 읽기·수정은 자동 · 자동 판단 · 모두 자동.
 * 자동 판단(auto)은 Claude Code를 auto 권한 모드로 띄워 Claude가 안전한 작업은 스스로 허용하고, 그 밖의 요청만 채팅에 올린다.
 * 올라온 요청과 다른 에이전트의 요청은 "파일 수정은 자동"과 같은 기준으로 다룬다.
 */
export type ApprovalMode = 'ask' | 'edits' | 'auto' | 'all';
export const APPROVAL_MODES: ApprovalMode[] = ['ask', 'edits', 'auto', 'all'];
export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'auto';

/**
 * 채팅 위쪽의 모드 메뉴 하나. 파일 수정 허용(allowEdits)과 승인 모드(approvalMode)를 함께 정한다.
 * - ask: 수정 허용, 매번 묻기 · smart: 수정 허용, 자동 판단 · nobreak: 수정 허용, 모두 자동 · plan: 읽기 전용
 * 예전의 "파일 수정은 자동"(edits)은 smart로 보인다.
 */
export type ChatMode = 'ask' | 'smart' | 'nobreak' | 'plan';
export const CHAT_MODES: ChatMode[] = ['ask', 'smart', 'nobreak', 'plan'];

export function chatModeOf(s: { allowEdits: boolean; approvalMode?: ApprovalMode }): ChatMode {
  if (!s.allowEdits) return 'plan';
  const m = s.approvalMode ?? DEFAULT_APPROVAL_MODE;
  return m === 'ask' ? 'ask' : m === 'all' ? 'nobreak' : 'smart';
}

/** 모드가 정하는 두 값. plan은 승인 모드를 바꾸지 않는다(다시 수정 모드로 돌아올 때 그대로 쓴다) */
export function chatModeSettings(mode: ChatMode): { allowEdits: boolean; approvalMode?: ApprovalMode } {
  if (mode === 'plan') return { allowEdits: false };
  return { allowEdits: true, approvalMode: mode === 'ask' ? 'ask' : mode === 'nobreak' ? 'all' : 'auto' };
}
