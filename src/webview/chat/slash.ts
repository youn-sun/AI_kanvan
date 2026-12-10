// 채팅 입력창의 슬래시 명령. 줄의 맨 앞에서만 인식하고, 본문 중간의 `/`는 메시지로 둔다.

import type { ChatAgentId } from '../../shared/chat';

export const SLASH_AGENTS: ChatAgentId[] = ['claude', 'codex', 'cursor'];

export type SlashAction = 'clear' | 'readonly' | 'stop' | 'model' | 'model-agent';

export interface SlashSuggestion {
  /** 실행하거나 이어서 칠 명령. 예: `/model claude` */
  command: string;
  action: SlashAction;
  agent?: ChatAgentId;
  /** 고르면 실행하지 않고 인자를 이어서 입력하게 한다 (`/model `). */
  insert?: boolean;
}

/** 커서가 맨 앞 `/명령` 안에 있으면 `/`를 뺀 쿼리. 아니면 undefined. */
export function slashQuery(text: string, caret: number): string | undefined {
  if (caret < 1) return undefined;
  const head = text.slice(0, caret);
  if (!head.startsWith('/') || head.includes('\n') || text.slice(caret).trim() !== '') return undefined;
  if (!/^\/[a-z]*$/i.test(head) && !/^\/model\s+[a-z]*$/i.test(head)) return undefined;
  return head.slice(1).toLowerCase();
}

const TOPS: SlashSuggestion[] = [
  { command: '/clear', action: 'clear' },
  { command: '/model', action: 'model', insert: true },
  { command: '/readonly', action: 'readonly' },
  { command: '/stop', action: 'stop' },
];

/** 쿼리에 맞는 명령. `/model`까지 쳤으면 에이전트 선택도 같이 보여 준다. */
export function slashSuggestions(query: string): SlashSuggestion[] {
  if (query === 'model' || query.startsWith('model ')) {
    const arg = query.startsWith('model ') ? query.slice('model '.length).trim() : '';
    const agents = SLASH_AGENTS.filter((id) => id.startsWith(arg)).map(
      (agent): SlashSuggestion => ({ command: `/model ${agent}`, action: 'model-agent', agent }),
    );
    return query === 'model' ? [TOPS[1]!, ...agents] : agents;
  }
  return TOPS.filter((c) => c.command.slice(1).startsWith(query));
}

/** Enter로 바로 실행할 완성된 명령. `/model`처럼 인자가 더 필요하면 undefined. */
export function exactSlash(text: string): SlashSuggestion | undefined {
  const command = text.trim().toLowerCase();
  if (!command.startsWith('/')) return undefined;
  return slashSuggestions(command.slice(1)).find((s) => s.command === command && !s.insert);
}
