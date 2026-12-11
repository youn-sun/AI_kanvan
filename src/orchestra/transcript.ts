// 오케스트레이션 대화 기록. 모든 요청·응답을 순서대로 남기고 JSON과 Markdown으로 저장한다.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Speaker } from './agents';

export type Phase = 'request' | 'consult' | 'debate' | 'brief' | 'implement' | 'review' | 'fix' | 'done' | 'error';

export interface Turn {
  at: string;
  phase: Phase;
  from: Speaker;
  to?: Speaker;
  text: string;
  /** 실패·재시도처럼 본문이 아닌 알림 */
  note?: boolean;
}

export type Outcome = 'running' | 'passed' | 'changes_left' | 'not_reviewed' | 'failed' | 'aborted';

export interface TranscriptData {
  id: string;
  request: string;
  cwd: string;
  cardId?: string;
  startedAt: string;
  endedAt?: string;
  outcome: Outcome;
  sessions: Partial<Record<Speaker, string>>;
  changes: string[];
  turns: Turn[];
}

const LABELS: Record<Speaker, string> = { user: 'User', orchestrator: 'Orchestrator', gpt: 'GPT', cursor: 'Cursor', coder: 'Coder' };

export class Transcript {
  readonly data: TranscriptData;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    readonly dir: string,
    init: { id: string; request: string; cwd: string; cardId?: string },
    private readonly onTurn?: (turn: Turn) => void,
  ) {
    this.data = { ...init, startedAt: new Date().toISOString(), outcome: 'running', sessions: {}, changes: [], turns: [] };
  }

  add(turn: Omit<Turn, 'at'>): Turn {
    const full = { at: new Date().toISOString(), ...turn };
    this.data.turns.push(full);
    this.onTurn?.(full);
    void this.save();
    return full;
  }

  /** 특정 단계에서 한 참여자가 마지막으로 한 말 */
  last(from: Speaker, phases?: Phase[]): string | undefined {
    return this.data.turns.filter((t) => t.from === from && !t.note && (!phases || phases.includes(t.phase))).at(-1)?.text;
  }

  finish(outcome: Outcome): Promise<void> {
    this.data.outcome = outcome;
    this.data.endedAt = new Date().toISOString();
    return this.save();
  }

  /** 저장이 겹치지 않도록 순서대로 쓴다. */
  save(): Promise<void> {
    this.saving = this.saving
      .then(async () => {
        await fs.mkdir(this.dir, { recursive: true });
        await fs.writeFile(path.join(this.dir, 'transcript.json'), JSON.stringify(this.data, null, 2) + '\n');
        await fs.writeFile(path.join(this.dir, 'transcript.md'), toMarkdown(this.data));
      })
      .catch(() => undefined);
    return this.saving;
  }
}

export function toMarkdown(d: TranscriptData): string {
  const head = [
    `# Orchestra ${d.id}`,
    '',
    `- Request: ${d.request.split('\n')[0]}`,
    ...(d.cardId ? [`- Card: ${d.cardId}`] : []),
    `- Started: ${d.startedAt}${d.endedAt ? ` · Ended: ${d.endedAt}` : ''}`,
    `- Outcome: ${d.outcome}`,
    ...(d.changes.length ? [`- Changed files: ${d.changes.join(', ')}`] : []),
    '',
  ];
  const body = d.turns.map((t) => {
    const who = `${LABELS[t.from]}${t.to ? ` → ${LABELS[t.to]}` : ''}`;
    return t.note ? `> _${t.at} · ${t.phase} · ${who}: ${t.text}_\n` : `## ${t.phase} · ${who}\n\n_${t.at}_\n\n${t.text}\n`;
  });
  return [...head, ...body].join('\n');
}
