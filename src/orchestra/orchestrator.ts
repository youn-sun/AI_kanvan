// GPT·Cursor 자문 → 서로 의견 맞추기 → 작업 지시서 → 코더 구현 → GPT·Cursor 리뷰 → 수정 반복.
// 참여자와 작업 폴더는 주입받아 실제 CLI 없이도 흐름을 시험할 수 있다.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ReviewFinding } from '../core/runs';
import { parseReview } from '../runner/prompt';
import { AbortedError, withRetry, type Agent, type AgentReply } from './agents';
import { buildBrief, consultPrompt, debatePrompt, fixPrompt, implementPrompt, reviewPrompt, type CardContext } from './prompts';
import type { Outcome, Phase, Transcript } from './transcript';
import type { Workspace } from './workspace';

export interface OrchestraSettings {
  /** 자문 뒤 서로의 답을 보고 고치는 횟수. 0이면 바로 지시서를 만든다. */
  rounds: number;
  /** 리뷰 지적을 고치는 최대 횟수 */
  maxFixes: number;
  review: boolean;
  consultTimeoutMs: number;
  coderTimeoutMs: number;
  retries: number;
  retryDelayMs: number;
}

export const DEFAULT_SETTINGS: OrchestraSettings = {
  rounds: 1,
  maxFixes: 2,
  review: true,
  consultTimeoutMs: 10 * 60_000,
  coderTimeoutMs: 40 * 60_000,
  retries: 1,
  retryDelayMs: 5_000,
};

export interface OrchestraInput {
  request: string;
  card?: CardContext;
  agents: { gpt?: Agent; cursor?: Agent; coder: Agent };
  workspace: Workspace;
  transcript: Transcript;
  settings: OrchestraSettings;
  signal?: AbortSignal;
}

export interface OrchestraResult {
  outcome: Outcome;
  briefPath?: string;
  changes: string[];
  findings: { by: string; finding: ReviewFinding }[];
  error?: string;
}

/** 리뷰에 붙여 보낼 diff 길이. 파일을 읽을 수 있는 리뷰어는 나머지를 직접 본다. */
const REVIEW_DIFF_CHARS = 60_000;

type Advisor = 'gpt' | 'cursor';

export async function runOrchestra(input: OrchestraInput): Promise<OrchestraResult> {
  const { transcript: log, settings: s, agents, signal } = input;
  const advisors = (['gpt', 'cursor'] as const).filter((id) => agents[id]);
  let changes: string[] = [];
  let findings: OrchestraResult['findings'] = [];

  const note = (phase: Phase, text: string, from: 'orchestrator' | Advisor | 'coder' = 'orchestrator') => log.add({ phase, from, text, note: true });

  /** 한 참여자에게 보내고 받는다. 대화 기록에 요청과 응답을 모두 남긴다. */
  const ask = async (agent: Agent, phase: Phase, prompt: string, timeoutMs: number): Promise<AgentReply> => {
    log.add({ phase, from: 'orchestrator', to: agent.id, text: prompt });
    const reply = await withRetry(() => agent.send(prompt, { timeoutMs, signal }), {
      retries: s.retries,
      baseDelayMs: s.retryDelayMs,
      signal,
      onRetry: (n, err) => note(phase, `retry ${n}/${s.retries}: ${(err as Error).message}`, agent.id),
    });
    if (reply.sessionId) log.data.sessions[agent.id] = reply.sessionId;
    log.add({ phase, from: agent.id, to: 'orchestrator', text: reply.text });
    return reply;
  };

  /** 여러 자문자에게 동시에 보낸다. 실패한 쪽은 기록만 하고 빠진다. */
  const askAll = async (phase: Phase, ids: readonly Advisor[], prompt: (id: Advisor) => string): Promise<Partial<Record<Advisor, string>>> => {
    const results = await Promise.allSettled(ids.map((id) => ask(agents[id]!, phase, prompt(id), s.consultTimeoutMs)));
    const out: Partial<Record<Advisor, string>> = {};
    results.forEach((r, i) => {
      const id = ids[i]!;
      if (r.status === 'fulfilled') out[id] = r.value.text;
      else if (r.reason instanceof AbortedError) throw r.reason;
      else note(phase, `${agents[id]!.label} failed: ${(r.reason as Error).message}`, id);
    });
    if (signal?.aborted) throw new AbortedError();
    return out;
  };

  const finish = async (outcome: Outcome, extra: Partial<OrchestraResult> = {}): Promise<OrchestraResult> => {
    log.data.changes = changes;
    await log.finish(outcome);
    return { outcome, changes, findings, ...extra };
  };

  try {
    log.add({ phase: 'request', from: 'user', text: input.request });
    if (!advisors.length) throw new Error('no advisor (GPT or Cursor) is available');
    await input.workspace.snapshot();

    // 1. 자문: 같은 요청을 두 자문자에게 동시에 보낸다.
    const answers = await askAll('consult', advisors, (id) => consultPrompt(id, input.request, input.card, !agents[id]!.canReadFiles));
    let live = advisors.filter((id) => answers[id]);
    if (!live.length) throw new Error('every advisor failed; see the notes above');

    // 2. 토론: 서로의 최신 답을 넘겨 계획을 고친다. 같은 세션으로 이어 가므로 앞의 대화를 기억한다.
    for (let round = 1; round <= s.rounds && live.length === 2; round++) {
      const prev = { ...answers };
      const revised = await askAll('debate', live, (id) => debatePrompt(id, prev[id === 'gpt' ? 'cursor' : 'gpt']!, round, s.rounds));
      Object.assign(answers, revised);
      live = live.filter((id) => revised[id]);
    }

    // 3. 작업 지시서
    const brief = buildBrief(input.request, input.card, answers.gpt, answers.cursor);
    const briefPath = path.join(log.dir, 'brief.md');
    await fs.mkdir(log.dir, { recursive: true });
    await fs.writeFile(briefPath, brief);
    log.add({ phase: 'brief', from: 'orchestrator', text: brief });

    // 4. 구현
    const coder = agents.coder;
    await ask(coder, 'implement', implementPrompt(briefPath, brief, input.card), s.coderTimeoutMs);
    ({ files: changes } = await input.workspace.changes());
    note('implement', changes.length ? `changed: ${changes.join(', ')}` : 'no file changed');

    // 5. 리뷰와 수정
    if (!s.review) return await finish('not_reviewed', { briefPath });
    const reviewers = advisors.filter((id) => answers[id]);
    for (let fix = 0; ; fix++) {
      const current = await input.workspace.changes();
      changes = current.files;
      const diff = current.diff.length > REVIEW_DIFF_CHARS ? `${current.diff.slice(0, REVIEW_DIFF_CHARS)}\n… (truncated; run git diff to see the rest)` : current.diff;
      const reviews = await askAll('review', reviewers, () => reviewPrompt(input.request, current.files, diff));
      findings = [];
      let verdicts = 0;
      for (const id of reviewers) {
        const r = parseReview(reviews[id]);
        if (!r) {
          if (reviews[id]) note('review', `${agents[id]!.label}: no verdict JSON; ignored`, id);
          continue;
        }
        verdicts++;
        if (r.verdict === 'changes_requested') findings.push(...r.findings.map((finding) => ({ by: agents[id]!.label, finding })));
      }
      if (!verdicts) return await finish('not_reviewed', { briefPath });
      if (!findings.length) return await finish('passed', { briefPath });
      if (fix >= s.maxFixes) return await finish('changes_left', { briefPath });
      await ask(coder, 'fix', fixPrompt(findings), s.coderTimeoutMs);
    }
  } catch (err) {
    if (err instanceof AbortedError || signal?.aborted) {
      note('error', 'aborted by user');
      return finish('aborted');
    }
    const message = (err as Error).message;
    note('error', message);
    ({ files: changes } = await input.workspace.changes().catch(() => ({ files: changes })));
    return finish('failed', { error: message });
  }
}
