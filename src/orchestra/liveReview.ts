// 실시간 리뷰: 에이전트가 코드를 고치는 동안 다른 에이전트가 diff를 보고 피드백한다.
// 작성자는 멈추지 않는다. 피드백은 채팅에 올리고, 작성자 세션의 다음 도구 사용 때 Hook(PostToolUse)으로 넣는다.

import { AGENT_NAMES, type ChatAgentId } from '../shared/chat';

export interface LiveReviewHooks {
  /** 고친 파일들의 지금 diff (새 파일은 내용 전체) */
  diff: (files: string[], cwd?: string) => Promise<string>;
  /** 실행 중인 세션에 피드백을 넣는다. 다음 Hook 이벤트 때 에이전트 맥락으로 들어간다 */
  deliver: (tool: ChatAgentId, sessionId: string, text: string) => Promise<void>;
  /**
   * 작성이 끝났을 때 아직 Hook이 가져가지 않은 피드백을 치우고 그 개수를 돌려준다(0이면 모두 전달됨).
   * 남겨 두면 다음 세션 시작 때 엉뚱하게 들어가고, 채팅 기록으로 이미 다음 요청에 전해진다.
   */
  undeliver?: (tool: ChatAgentId, sessionId: string) => Promise<number>;
  /**
   * 이 세션에 작업 도중 피드백을 넣을 수 있는지. false면(예: Hook이 돌지 않는 Cursor ACP 세션) 넣지 않고
   * "다음 요청에 전달"로 표시한다. 리뷰는 채팅 기록으로 작성자의 다음 요청에 들어간다. 없으면 항상 넣는다.
   */
  canDeliver?: (tool: ChatAgentId, sessionId: string) => boolean;
  /** 마지막 수정 뒤 이만큼 조용하면 리뷰한다 */
  quietMs?: number;
  /** 같은 작업에서 리뷰 사이 최소 간격 */
  intervalMs?: number;
}

export const LIVE_QUIET_MS = 8_000;
export const LIVE_INTERVAL_MS = 30_000;
const DIFF_CHARS = 40_000;

/** 리뷰어. 고른 리뷰어가 작성자와 같으면 다른 에이전트가 맡는다. */
export function pickReviewer(writer: ChatAgentId, preferred?: ChatAgentId): ChatAgentId {
  if (preferred && preferred !== writer) return preferred;
  return writer === 'codex' ? 'claude' : 'codex';
}

/** 문제가 없다는 답. 이때는 작성자에게 전달하지 않는다. */
export function isLgtm(text: string): boolean {
  return /^\s*(\*\*)?(LGTM|문제\s*없)/i.test(text);
}

export function reviewPrompt(writer: ChatAgentId, request: string, files: string[], diff: string, earlier: string[] = []): string {
  const clipped = diff.length > DIFF_CHARS ? `${diff.slice(0, DIFF_CHARS)}\n… (truncated)` : diff;
  // 같은 작성에서 앞서 한 지적. 다시 말하지 않게 하고, 고쳐졌는지만 본다.
  const before = earlier.length
    ? `\n\nYou already reported these earlier in this run. Do not repeat them; mention one only if the new diff makes it worse:\n${earlier.map((e, i) => `--- earlier review ${i + 1}\n${e}`).join('\n')}`
    : '';
  return `You are a live code reviewer. ${AGENT_NAMES[writer]} is still writing code for this request and has NOT finished:

${request}

Changed so far: ${files.join(', ')}

\`\`\`diff
${clipped}
\`\`\`

Review only this in-progress diff. Do not modify files. Report at most 5 concrete problems that would be costly to fix later: bugs, broken contracts, security issues, missed edge cases, or a wrong direction. Cite file:line. Skip style nits and anything that is obviously unfinished work in progress.
If nothing important is wrong (or nothing new), reply with exactly "LGTM" and nothing else. Reply in the language of the request, concisely.${before}`;
}

/** 작성자에게 넣을 피드백 문구 */
export function feedbackText(reviewer: ChatAgentId, text: string): string {
  return `[Live review from ${AGENT_NAMES[reviewer]} on your in-progress changes — consider it before you continue; ignore points you already handled]\n${text}`;
}

/**
 * 한 번의 작성 실행에 붙는 리뷰 일정. 파일이 바뀌면 조용해질 때까지 기다렸다가(quiet) 리뷰하고,
 * 리뷰 사이 간격(interval)을 지킨다. 수정이 이어져도 조용해지기만 기다리지는 않는다.
 */
export class LiveSession {
  private readonly files = new Set<string>();
  private dirtySince?: number;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private current?: Promise<void>;
  private lastAt = -Infinity;

  constructor(
    private readonly run: (files: string[]) => Promise<void>,
    private readonly quietMs = LIVE_QUIET_MS,
    private readonly intervalMs = LIVE_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  touch(files: string[]): void {
    if (this.closed || !files.length) return;
    for (const f of files) this.files.add(f);
    this.dirtySince ??= this.now();
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || this.current || this.dirtySince === undefined) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    const deadline = this.dirtySince + Math.max(this.quietMs, this.intervalMs);
    const scheduledAt = Math.max(this.lastAt + this.intervalMs, Math.min(now + this.quietMs, deadline));
    this.timer = setTimeout(() => void this.fire(), Math.max(0, scheduledAt - now));
  }

  private fire(): Promise<void> {
    this.timer = undefined;
    if (this.dirtySince === undefined || this.current) return this.current ?? Promise.resolve();
    this.dirtySince = undefined;
    this.lastAt = this.now();
    this.current = this.run([...this.files])
      .catch(() => undefined)
      .finally(() => {
        this.current = undefined;
        this.schedule();
      });
    return this.current;
  }

  /** 작성이 끝났다. final이면 아직 리뷰하지 않은 변경을 한 번 더 본다. */
  async close(final: boolean): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.current;
    if (final && this.dirtySince !== undefined) {
      this.dirtySince = undefined;
      await this.run([...this.files]).catch(() => undefined);
    }
  }
}
