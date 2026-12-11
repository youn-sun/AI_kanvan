// 채팅에서 채팅 밖 세션(카드에 연결된 에이전트 세션)으로 메시지 한 통을 보낸다(8단계).
// 사용자 메시지의 한 줄 `@claude inbox TASK-5: 내용`을 읽어, 그 카드에 연결된 그 에이전트의 세션 outbox에 넣는다.
// 받는 세션은 다음 Hook(도구 사용·요청 제출) 때 이 글을 맥락으로 한 번 받고, outbox는 지워진다(기존 E-12 방식).
// 받을 세션을 추측하지 않는다: 카드 ID를 적어야 하고, 그 카드에 그 에이전트 세션이 없으면 보내지 않는다.
// 사용자 메시지와 채팅 에이전트의 답 모두에서 읽는다. 답에서 읽은 줄은 답 본문에서 빼고(다음 채팅 프롬프트에 다시 들어가지 않게)
// 보낸 에이전트를 받는 글에 밝힌다. 채팅에는 어디로 무엇을 보냈는지 배지로 남는다.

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
  let fenced = false;
  for (const line of text.split('\n')) {
    // 코드 블록 안의 줄은 예시일 수 있으니 보내지 않는다.
    if (/^\s*```/.test(line)) fenced = !fenced;
    const m = fenced ? null : LINE.exec(line);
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

/** 받는 세션이 볼 글. 채팅에서 누가(사용자 또는 채팅의 에이전트) 보낸 것인지 밝힌다 */
export function inboxText(d: InboxDirective, from = 'user'): string {
  const who = from === 'user' ? 'The user' : `The ${from} agent in the chat`;
  return `[Agent Board chat] ${who} sends this message to your session for card ${d.cardId}:\n${d.message}`;
}
