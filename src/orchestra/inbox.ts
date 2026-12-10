// 채팅에서 채팅 밖 세션(카드에 연결된 에이전트 세션)으로 메시지 한 통을 보낸다(8단계).
// 사용자 메시지의 한 줄 `@claude inbox TASK-5: 내용`을 읽어, 그 카드에 연결된 그 에이전트의 세션 outbox에 넣는다.
// 받는 세션은 다음 Hook(도구 사용·요청 제출) 때 이 글을 맥락으로 한 번 받고, outbox는 지워진다(기존 E-12 방식).
// 받을 세션을 추측하지 않는다: 카드 ID를 적어야 하고, 그 카드에 그 에이전트 세션이 없으면 보내지 않는다.
// 에이전트의 답에서는 읽지 않는다(다른 세션에 지시를 넣는 통로가 되지 않게 사용자 메시지만).

import { ROLES, type ToolId } from '../core/types';
import type { SessionBinding, SessionBindings } from '../runner/runStore';
import { resolveAlias } from '../shared/chat';

export interface InboxDirective {
  agent: ToolId;
  cardId: string;
  message: string;
}

const LINE = /^\s*@([\p{L}\p{N}_-]+)\s+inbox\s+([A-Za-z][A-Za-z0-9]*-\d+)\s*:\s*(\S.*)$/u;

/** 메시지에서 inbox 줄을 꺼낸다. 남은 글(rest)은 채팅 에이전트에게 평소처럼 보낸다 */
export function parseInbox(text: string): { directives: InboxDirective[]; rest: string } {
  const directives: InboxDirective[] = [];
  const rest: string[] = [];
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    const agents = m ? resolveAlias(m[1]!.toLowerCase()) : [];
    if (m && agents.length === 1) directives.push({ agent: agents[0]!, cardId: m[2]!.toUpperCase(), message: m[3]!.trim() });
    else rest.push(line);
  }
  return { directives, rest: rest.join('\n').trim() };
}

/** 카드에 연결된 그 에이전트의 세션. 구현자 → 리뷰어 순으로 찾는다 */
export function inboxTarget(bindings: SessionBindings, d: InboxDirective): SessionBinding | undefined {
  const card = bindings[d.cardId];
  for (const role of ROLES) {
    const b = card?.[role];
    if (b?.tool === d.agent && b.sessionId) return b;
  }
  return undefined;
}

/** 받는 세션이 볼 글. 채팅에서 사용자가 보낸 것임을 밝힌다 */
export function inboxText(d: InboxDirective): string {
  return `[Agent Board chat] The user sends this message to your session for card ${d.cardId}:\n${d.message}`;
}
