// 역할 규칙과 단계별 지시문. GPT는 설계, Cursor는 코드베이스, 코더는 구현을 맡는다.

import type { ReviewFinding } from '../core/runs';

export interface CardContext {
  id: string;
  title: string;
  docs: { intent: string; spec: string; plan: string };
  /** 파일을 못 읽는 참여자에게 붙여 보낼 문서 내용 */
  contents?: { intent?: string; spec?: string; plan?: string };
}

/** 누구에게 무엇을 맡기는지. 의견이 갈리면 이 규칙으로 정한다. */
export const ROUTING = {
  gpt: {
    role: 'architect',
    owns: 'requirement interpretation, design decisions, edge cases, risks and the test strategy',
  },
  cursor: {
    role: 'codebase navigator',
    owns: 'which files, functions and existing patterns to touch, and the concrete edit steps in this repository',
  },
  coder: {
    role: 'implementer',
    owns: 'writing the code and running the checks, following the brief',
  },
} as const;

export const TIE_BREAK = `When GPT and Cursor disagree: follow GPT on what to build and why (design, behavior, risks); follow Cursor on where and how it fits the existing code (files, APIs, conventions). If a disagreement fits neither, pick the smaller change and say so in your report.`;

const LANGUAGE = 'Write in the language of the user request.';

export const PLAN_JSON = `End your reply with exactly one fenced JSON block:
\`\`\`json
{"summary": "the approach in one or two sentences", "steps": ["ordered concrete step"], "files": ["path/to/file"], "risks": ["risk or edge case"], "tests": ["check to run or test to add"], "open_questions": ["only what truly needs a human"]}
\`\`\``;

function cardBlock(card: CardContext | undefined, inline: boolean): string {
  if (!card) return '';
  const paths = `\nTask card ${card.id}: ${card.title}\n- intent: ${card.docs.intent}\n- spec: ${card.docs.spec}\n- plan: ${card.docs.plan}\n`;
  if (!inline || !card.contents) return `${paths}Read these documents first.\n`;
  const c = card.contents;
  return `${paths}${c.intent ? `\n--- intent.md ---\n${c.intent}\n` : ''}${c.spec ? `\n--- spec.md ---\n${c.spec}\n` : ''}${c.plan ? `\n--- plan.md ---\n${c.plan}\n` : ''}`;
}

export function consultPrompt(who: 'gpt' | 'cursor', request: string, card: CardContext | undefined, inline: boolean): string {
  const me = ROUTING[who];
  const other = who === 'gpt' ? 'Cursor (codebase navigator)' : 'GPT (architect)';
  const tools = inline
    ? 'You cannot see the repository; reason from the request and documents above, and say what you would need to verify.'
    : 'You may read files in the current directory, but do not modify anything.';
  return `You are the ${me.role} in a coding orchestration run by Agent Board.
You own: ${me.owns}. ${other} answers the same request in parallel, and a coding agent will implement the merged result.
${cardBlock(card, inline)}
User request:
"""
${request}
"""

${tools}
Answer from your role only, concretely and briefly. ${LANGUAGE}

${PLAN_JSON}`;
}

export function debatePrompt(who: 'gpt' | 'cursor', otherAnswer: string, round: number, rounds: number): string {
  const other = who === 'gpt' ? 'Cursor (codebase navigator)' : 'GPT (architect)';
  return `Round ${round}/${rounds}. Here is ${other}'s answer to the same request:
"""
${otherAnswer}
"""

Point out anything you disagree with and why, accept what is better, and give your revised final plan. ${TIE_BREAK}
${LANGUAGE}

${PLAN_JSON}`;
}

export interface PlanJson {
  summary?: string;
  steps: string[];
  files: string[];
  risks: string[];
  tests: string[];
  openQuestions: string[];
}

/** 응답의 마지막 ```json 블록에서 계획을 읽는다. */
export function parsePlan(reply: string | undefined): PlanJson | undefined {
  if (!reply) return undefined;
  const blocks = [...reply.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!).reverse();
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : []);
  for (const block of blocks) {
    try {
      const v = JSON.parse(block) as Record<string, unknown>;
      if (!v || typeof v !== 'object' || (!('summary' in v) && !('steps' in v))) continue;
      return {
        summary: typeof v.summary === 'string' ? v.summary.trim() : undefined,
        steps: list(v.steps),
        files: list(v.files),
        risks: list(v.risks),
        tests: list(v.tests),
        openQuestions: list(v.open_questions),
      };
    } catch {
      continue;
    }
  }
  return undefined;
}

function stripJson(text: string): string {
  return text.replace(/```(?:json)?\s*\n[\s\S]*?```\s*$/, '').trim();
}

function section(title: string, plan: PlanJson | undefined, raw: string | undefined): string {
  if (!raw) return `### ${title}\n\n(no answer)\n`;
  if (!plan) return `### ${title}\n\n${raw.trim()}\n`;
  const items = (name: string, xs: string[], numbered = false) =>
    xs.length ? `**${name}**\n${xs.map((x, i) => `${numbered ? `${i + 1}.` : '-'} ${x}`).join('\n')}\n` : '';
  const notes = stripJson(raw);
  return [
    `### ${title}`,
    '',
    plan.summary ? `${plan.summary}\n` : '',
    items('Steps', plan.steps, true),
    items('Files', plan.files),
    items('Risks', plan.risks),
    items('Tests', plan.tests),
    items('Open questions', plan.openQuestions),
    notes ? `<details><summary>Full answer</summary>\n\n${notes}\n\n</details>\n` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 두 자문 결과를 코더에게 넘길 작업 지시서로 합친다. */
export function buildBrief(request: string, card: CardContext | undefined, gpt: string | undefined, cursor: string | undefined): string {
  return `# Coding brief

## User request

${request}
${card ? `\nTask card ${card.id}: ${card.title} (intent: ${card.docs.intent}, spec: ${card.docs.spec}, plan: ${card.docs.plan})\n` : ''}
## Roles

- GPT (${ROUTING.gpt.role}): ${ROUTING.gpt.owns}
- Cursor (${ROUTING.cursor.role}): ${ROUTING.cursor.owns}
- You (${ROUTING.coder.role}): ${ROUTING.coder.owns}

${TIE_BREAK}

## Advice

${section('GPT — design', parsePlan(gpt), gpt)}
${section('Cursor — codebase', parsePlan(cursor), cursor)}`;
}

const REPORT = `When you finish, end your reply with exactly one fenced JSON block:
\`\`\`json
{"result": "what changed, in one sentence", "remaining": ["follow-up"], "blocker": "only when blocked", "checks": [{"command": "npm test", "outcome": "pass" | "fail" | "not_run", "detail": "short result"}]}
\`\`\``;

export function implementPrompt(briefPath: string, brief: string, card: CardContext | undefined): string {
  return `You are the implementer in a coding orchestration run by Agent Board. GPT and Cursor discussed the user request; their merged advice is below (also saved at ${briefPath}).

${brief}

Implement the request in the current directory now.
- Follow the brief; use your judgment where the advice is wrong for the actual code, and say so.
- Keep the change focused; do not refactor unrelated code.
- Run the relevant checks (tests, typecheck, lint) if you can.
${card ? `- When you fully complete a checklist item in ${card.docs.plan}, change "- [ ]" to "- [x]". Do not edit intent.md or spec.md.\n` : ''}${LANGUAGE}

${REPORT}`;
}

export function reviewPrompt(request: string, files: string[], diff: string): string {
  return `The coding agent implemented the request you advised on. Review the change; do not modify any files.

User request:
"""
${request}
"""

Changed files: ${files.length ? files.join(', ') : '(none)'}

\`\`\`diff
${diff || '(empty diff)'}
\`\`\`

Check it against the plan you agreed on, from your role. Report only real problems (bugs, missed requirements, broken conventions), not style preferences.
${LANGUAGE}

End your reply with exactly one fenced JSON block:
\`\`\`json
{"verdict": "pass" | "changes_requested", "findings": [{"file": "path", "line": 1, "severity": "high" | "medium" | "low", "message": "the problem, why it matters, and how to fix it"}]}
\`\`\``;
}

export function fixPrompt(findings: { by: string; finding: ReviewFinding }[]): string {
  const list = findings
    .map(({ by, finding: f }) => `- [${by}${f.severity ? `, ${f.severity}` : ''}] ${f.file ? `${f.file}${f.line !== undefined ? `:${f.line}` : ''}: ` : ''}${f.message}`)
    .join('\n');
  return `The reviewers requested changes. Fix these findings in the current directory; if one is wrong, explain why instead of changing the code.

${list}

${REPORT}`;
}
