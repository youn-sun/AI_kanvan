// CLI stdout 한 줄에서 진행 중 활동(도구 호출)과 중간 답변을 뽑는다. 채팅 화면의 "지금 하는 일" 표시용.

import { obj, parseJsonLine, str } from '../adapters/types';
import type { ToolId } from '../core/types';

export interface LineActivity {
  /** 예: "Read src/a.ts", "$ npm test" */
  activity?: string;
  /** 최종 답이 오기 전의 중간 답변 */
  draft?: string;
}

const short = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function describe(name: string, input: Record<string, unknown>): string {
  const target = str(input.file_path) ?? str(input.path) ?? str(input.notebook_path) ?? str(input.command) ?? str(input.pattern) ?? str(input.url) ?? str(input.description);
  return short(target ? `${name} ${target.split('\n')[0]}` : name);
}

export function lineActivity(tool: ToolId, line: string): LineActivity {
  const e = parseJsonLine(line);
  if (!e) return {};
  // 상주 ACP 에이전트가 진행 상황을 이 형식으로 알린다(acp.ts의 progressLine).
  if (e.type === 'agent-board.progress') return { activity: str(e.activity), draft: str(e.draft) };
  if (tool === 'claude') {
    if (e.type !== 'assistant') return {};
    const content = Array.isArray(obj(e.message).content) ? (obj(e.message).content as unknown[]) : [];
    const blocks = content.map(obj);
    const use = blocks.filter((b) => b.type === 'tool_use').at(-1);
    const text = blocks.filter((b) => b.type === 'text').map((b) => str(b.text) ?? '').join('\n').trim();
    return { activity: use ? describe(String(use.name), obj(use.input)) : undefined, draft: text || undefined };
  }
  if (tool === 'codex') {
    const item = obj(e.item);
    if (e.type !== 'item.started' && e.type !== 'item.completed') return {};
    if (item.type === 'command_execution') return { activity: short(`$ ${str(item.command) ?? ''}`) };
    if (item.type === 'file_change') {
      const paths = (Array.isArray(item.changes) ? item.changes : []).map((c) => str(obj(c).path)).filter(Boolean);
      return { activity: short(`Edit ${paths.join(', ')}`) };
    }
    if (item.type === 'reasoning') return { activity: 'Thinking' };
    if (item.type === 'agent_message' && e.type === 'item.completed') return { draft: str(item.text) };
    return {};
  }
  // cursor
  if (e.type === 'tool_call' && e.subtype === 'started') {
    const call = obj(e.tool_call);
    const [key] = Object.keys(call);
    if (!key) return {};
    const name = key.replace(/ToolCall$/, '');
    return { activity: describe(name[0]!.toUpperCase() + name.slice(1), obj(obj(call[key]).args)) };
  }
  if (e.type === 'assistant') {
    const content = Array.isArray(obj(e.message).content) ? (obj(e.message).content as unknown[]) : [];
    const text = content.map(obj).filter((b) => b.type === 'text').map((b) => str(b.text) ?? '').join('').trim();
    return { draft: text || undefined };
  }
  return {};
}
