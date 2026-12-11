// `.agent-board/local/`의 실행 기록. Git으로 공유하지 않는다 (spec 1.1).

import { randomBytes } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { SEEN_LIMIT, replay, type AgentEvent, type RunsState } from '../core/runs';
import type { Role, ToolId } from '../core/types';
import { outboxFile } from './outbox';
import { pathExists, readTextIfExists, toJson, writeFileAtomic } from '../storage/fsutil';

/** 카드를 찾아 회차로 다시 보낸 이벤트의 ID 꼬리 */
export const LINKED_SUFFIX = ':linked';

export function isLinkedEvent(event: AgentEvent): boolean {
  return event.eventId.endsWith(LINKED_SUFFIX);
}

/** 0.0.1의 반복 연결 버그로 `:linked`가 겹겹이 붙은 ID. 실제 이벤트가 아니므로 읽을 때 버린다. */
const LOOPED = `${LINKED_SUFFIX}${LINKED_SUFFIX}`;
/** runs.json에서 seenEventIds 배열의 한 항목인 줄. 요약 등 키가 있는 줄은 해당하지 않는다. */
const LOOPED_ID_LINE = /^\s*"[^"]*:linked:linked[^"]*",?$/;

/** events.jsonl 보관 기간. 이보다 오래된 이벤트는 불러올 때 로그에서 뺀다. */
export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000;

/**
 * 파일에서 마지막 줄바꿈까지의 크기. 다른 쪽이 줄을 덧붙이는 도중이면 끝의 반쪽 줄은 빼서,
 * 그 줄이 잘리지 않고 "그사이 덧붙은 부분"으로 온전히 남게 한다.
 */
async function completeLinesSize(file: string): Promise<number> {
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) return 0;
  try {
    const { size } = await handle.stat();
    // 끝에서부터 64KiB씩 거슬러 읽으며 마지막 줄바꿈을 찾는다(한 이벤트가 64KiB를 넘어도 반쪽 줄을 읽는 범위에 넣지 않게).
    const CHUNK = 64 * 1024;
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      await handle.read(buf, 0, buf.length, start);
      const nl = buf.lastIndexOf(0x0a);
      if (nl >= 0) return start + nl + 1;
      end = start;
    }
    return 0; // 줄바꿈이 하나도 없으면 아직 끝난 줄이 없다
  } finally {
    await handle.close();
  }
}

/**
 * events.jsonl에 덧붙이기와 로그 다시 쓰기가 겹치지 않게 하는 잠금. 같은 폴더를 연 다른 창의 저장소와도 공유한다.
 * 오래 남은 잠금(쓰던 쪽이 죽음)은 2분 뒤 치운다.
 */
async function withFileLock<T>(lock: string, fn: () => Promise<T>): Promise<T> {
  // 잡은 쪽은 시각을 계속 갱신하므로, 살아 있는 잠금이면 끝날 때까지 기다린다(불러오기가 길어도 이벤트를 잃지 않게).
  // 죽은 잠금은 아래에서 치운다. 상한은 무한정 멈추지 않기 위한 안전장치일 뿐이다.
  const deadline = Date.now() + 15 * 60_000;
  const token = randomBytes(8).toString('hex');
  for (;;) {
    try {
      const h = await fs.open(lock, 'wx');
      await h.writeFile(token);
      await h.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const stat = await fs.stat(lock).catch(() => undefined);
      // 잡은 쪽은 아래에서 시각을 계속 갱신하므로, 2분 넘게 그대로인 잠금은 죽은 프로세스의 것이다.
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.rm(lock, { force: true });
      else if (Date.now() > deadline) throw new Error(`events log is locked: ${lock}`);
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  // 오래 걸려도 살아 있는 잠금으로 보이게 시각을 갱신한다.
  const beat = setInterval(() => {
    const now = new Date();
    void fs.utimes(lock, now, now).catch(() => undefined);
  }, LOCK_STALE_MS / 4);
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    // 내가 만든 잠금만 지운다(그사이 다른 쪽이 죽은 잠금으로 보고 새로 잡았을 수 있다).
    if ((await fs.readFile(lock, 'utf8').catch(() => undefined)) === token) await fs.rm(lock, { force: true });
  }
}

const LOCK_STALE_MS = 120_000;

/** 경계 줄의 위치. 저장한 끝 위치의 줄이 같은 ID면 그 줄, 아니면 ID가 마지막으로 나온 줄. 없으면 -1. */
function boundaryIndex(events: AgentEvent[], ends: number[], eventId: string, endOffset?: number): number {
  if (endOffset !== undefined) {
    const at = ends.indexOf(endOffset);
    if (at >= 0 && events[at]!.eventId === eventId) return at;
  }
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.eventId === eventId) return i;
  return -1;
}

/** 같은 ID는 마지막 것만 남긴다(순서는 유지). */
function dedupeKeepLast(events: AgentEvent[]): AgentEvent[] {
  const lastAt = new Map<string, number>();
  events.forEach((e, i) => lastAt.set(e.eventId, i));
  return events.filter((e, i) => lastAt.get(e.eventId) === i);
}

/** 파일을 한 줄씩 읽는다. 버그로 커진 파일은 문자열 하나에 담을 수 없을 만큼 클 수 있다. */
/**
 * 줄을 바이트 그대로 나눠 읽는다. end는 그 줄(줄바꿈 포함)이 끝나는 실제 파일 위치다.
 * 문자열로 바꾼 뒤 길이를 다시 재면 깨진 UTF-8 바이트 때문에 위치가 어긋나므로, 위치는 바이트로만 센다.
 */
async function* readRawLines(file: string, from = 0, upTo?: number): AsyncGenerator<{ line: string; end: number }> {
  if (!(await pathExists(file))) return;
  if (upTo !== undefined && upTo <= from) return;
  const input = createReadStream(file, { start: from, ...(upTo !== undefined ? { end: upTo - 1 } : {}) });
  let pending = Buffer.alloc(0);
  let offset = from;
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let nl = buf.indexOf(0x0a);
    while (nl >= 0) {
      const raw = buf.subarray(0, nl);
      offset += nl + 1;
      yield { line: raw.toString('utf8').replace(/\r$/, ''), end: offset };
      buf = buf.subarray(nl + 1);
      nl = buf.indexOf(0x0a);
    }
    pending = Buffer.from(buf);
  }
  // 줄바꿈 없이 끝난 마지막 조각은 끝난 줄이 아니므로 내보내지 않는다.
}

async function* readLines(file: string): AsyncGenerator<string> {
  if (!(await pathExists(file))) return;
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) yield line;
}

export interface SessionBinding {
  tool: ToolId;
  sessionId: string;
  /** 세션을 찾았거나 시작한 폴더(절대 경로). CLI는 같은 폴더에서 열어야 세션을 찾는다 */
  cwd?: string;
}

/** 카드 ID → 역할 → 현재 세션 (E-5) */
export type SessionBindings = Record<string, Partial<Record<Role, SessionBinding>>>;

export interface UnlinkedSession {
  tool: ToolId;
  sessionId: string;
  cwd: string;
  /** 첫 요청 */
  prompt?: string;
  /** 숨긴 세션. 다시 목록에 넣지 않으려고 남긴다. */
  dismissed?: boolean;
}

export interface InboxItem {
  file: string;
  tool: ToolId;
  receivedAt: string;
  runId?: string;
  cardId?: string;
  /** 보드가 판단용으로 띄운 세션 */
  internal?: boolean;
  input: unknown;
}

export class RunStore {
  constructor(readonly localDir: string) {}

  private get runsFile(): string {
    return path.join(this.localDir, 'runs.json');
  }
  private get eventsFile(): string {
    return path.join(this.localDir, 'events.jsonl');
  }
  private get sessionsFile(): string {
    return path.join(this.localDir, 'sessions.json');
  }
  private get unlinkedFile(): string {
    return path.join(this.localDir, 'unlinked.json');
  }
  get outboxDir(): string {
    return path.join(this.localDir, 'outbox');
  }

  /**
   * 다음 Hook 실행 때 세션에 전달할 알림을 쌓는다 (E-12).
   * id를 주면 outbox에 함께 적고, 같은 id가 아직 outbox에 있으면 다시 쓰지 않는다(메시지함을 다시 맡은 창이 같은 글을 두 번 넣지 않게).
   * 돌려주는 값: 새로 썼으면 true, 이미 있어서 건너뛰었으면 false.
   */
  async pushOutbox(tool: ToolId, sessionId: string, message: string, id?: string): Promise<boolean> {
    const file = outboxFile(this.outboxDir, tool, sessionId);
    const text = await readTextIfExists(file);
    let messages: string[] = [];
    let ids: string[] = [];
    try {
      const parsed = text ? (JSON.parse(text) as { messages: string[]; ids?: string[] }) : undefined;
      messages = parsed?.messages ?? [];
      ids = parsed?.ids ?? [];
    } catch {
      messages = [];
    }
    if (id && ids.includes(id)) return false;
    await writeFileAtomic(file, toJson({ messages: [...messages, message], ...(id || ids.length ? { ids: id ? [...ids, id] : ids } : {}) }));
    return true;
  }

  get inboxDir(): string {
    return path.join(this.localDir, 'inbox');
  }
  runDir(cardId: string): string {
    return path.join(this.localDir, 'runs', cardId);
  }

  /**
   * H-5: 스냅샷을 읽고 이벤트 로그를 다시 적용한다. 이미 처리한 이벤트는 eventId로 걸러진다.
   * 반복 연결 버그로 쌓인 항목이 있으면 버리고 두 파일을 다시 쓴다.
   */
  async loadRuns(): Promise<RunsState> {
    await this.sweepTemp();
    // 스냅샷 읽기·반영·저장·로그 줄이기를 한 잠금 안에서 한다. 다른 창의 정리·덧붙이기·저장이 끼어들지 않으므로
    // 읽은 스냅샷과 로그가 최신이고, 다시 쓰는 로그도 읽은 것과 같다.
    return withFileLock(this.eventsLock, async () => {
      let looped = false;
      const kept: string[] = [];
      for await (const line of readLines(this.runsFile)) {
        // toJson은 seenEventIds를 한 줄에 하나씩 쓴다. 실행 기록 필드에는 이벤트 ID가 없다.
        if (LOOPED_ID_LINE.test(line)) looped = true;
        else kept.push(line);
      }
      let saved: Partial<RunsState> = {};
      if (kept.length > 0) {
        try {
          // 지운 줄이 배열의 마지막이었으면 앞 줄의 쉼표가 남는다.
          saved = JSON.parse(kept.join('\n').replace(/,(\s*\])/g, '$1')) as Partial<RunsState>;
        } catch {
          saved = {};
        }
      }
      // 끝난 줄까지만 이벤트로 읽고, 쓰던 쪽이 죽어 남은 반쪽 줄은 원래 바이트 그대로 보존한다.
      const size = await completeLinesSize(this.eventsFile);
      const read = await this.readEvents(size);
      const events = read.events;
      const ends = read.ends;

      // ① 읽은 로그를 모두 반영한다. 보관 기간 정리는 반영한 뒤에만 한다(반영 전 이벤트를 지우지 않게).
      let next: RunsState;
      const legacy = Array.isArray(saved.seenEventIds) && saved.seenEventIds.length > 0;
      if (saved.lastEventId || !legacy) {
        // 새 형식: 경계 뒤의 것만 다시 적용한다. 경계는 "그 줄이 끝나는 바이트 위치"로 찾는다. 그래서 A → B → A에서
        // 첫 A까지만 반영했으면 B를 적용하고, 마지막 A까지 반영했으면 B를 건너뛴다. 위치가 없거나 그 자리의 ID가 다르면
        // ID가 마지막으로 나온 곳으로 찾는다. 경계가 로그에 없으면 남은 것이 모두 그 뒤다.
        const at = saved.lastEventId ? boundaryIndex(events, ends, saved.lastEventId, saved.lastEventOffset) : -1;
        const applied = at >= 0 ? events.slice(0, at + 1) : [];
        const rest = at >= 0 ? events.slice(at + 1) : events;
        const base: RunsState = {
          runs: saved.runs ?? [],
          seenEventIds: applied.map((e) => e.eventId).slice(-SEEN_LIMIT),
          ...(saved.lastEventId ? { lastEventId: saved.lastEventId } : {}),
        };
        next = replay(base, rest);
      } else {
        // 예전 형식(처리한 ID 목록을 runs.json에 담던 때): 목록으로 걸러 다시 적용한다.
        next = replay({ runs: saved.runs ?? [], seenEventIds: saved.seenEventIds ?? [] }, events);
      }
      // ② 읽은 로그는 모두 반영됐으므로 경계를 로그의 마지막 줄(끝 위치 = 읽은 크기)로 맞춘다.
      const last = events.at(-1)?.eventId;
      const lastEnd = ends.at(-1);
      const boundaryMoved = !!last && (saved.lastEventId !== last || saved.lastEventOffset !== lastEnd);
      if (last) next = { ...next, lastEventId: last, lastEventOffset: lastEnd };

      // ③ 반영한 상태를 먼저 저장하고, 그 뒤에만 로그를 줄인다.
      const cutoff = Date.now() - EVENT_RETENTION_MS;
      // 경계(마지막 줄)는 오래돼도 남긴다. 경계보다 앞의 중복 ID는 이미 반영돼 의미가 없으니 마지막 것만 남겨,
      // 줄인 로그에서는 경계 ID가 한 번만 나오게 한다.
      const keptEvents = dedupeKeepLast(events.filter((e, i) => i === events.length - 1 || !(Date.parse(e.occurredAt) < cutoff)));
      const shrink = read.dropped > 0 || keptEvents.length < events.length;
      if (looped || legacy || boundaryMoved || shrink) await this.saveRuns(next);
      let readEnd = size;
      if (shrink) {
        const bodySize = await this.rewriteEvents(keptEvents, size);
        readEnd = bodySize;
        // 줄인 로그에서 경계(마지막 줄)가 끝나는 위치는 새 본문의 크기다. 그 전에 멈춰도 위의 저장본은 ID로 경계를 찾는다
        // (줄인 로그에서 경계 ID는 한 번만 나온다).
        if (last) {
          next = { ...next, lastEventOffset: bodySize };
          await this.saveRuns(next);
        }
      }
      // 이 저장소가 어디까지 읽었는지 기억한다. 이후 덧붙일 때 그 뒤에 다른 창이 쓴 이벤트를 먼저 받아 반영한다.
      // 로그가 아직 없으면 ino를 -1로 둔다. 나중에 다른 창이 만든 로그는 inode가 달라 처음부터(내가 본 이벤트 뒤) 읽는다.
      const ino = (await fs.stat(this.eventsFile).catch(() => undefined))?.ino ?? -1;
      this.pos = { ino, offset: readEnd, lastEventId: last };
      return next;
    });
  }

  /** 저장하다 끊겨 남은 임시 파일(.이름.xxxx.tmp)을 치운다. 한 시간이 지난 것만(지금 쓰는 중인 파일은 건드리지 않는다). */
  private async sweepTemp(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.localDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^\..+\.[0-9a-f]+\.tmp$/.test(name)) continue;
      const file = path.join(this.localDir, name);
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > 60 * 60_000) await fs.rm(file, { force: true });
    }
  }

  async loadEvents(): Promise<AgentEvent[]> {
    return (await this.readEvents()).events;
  }

  /** upTo: 이 바이트까지만 읽는다(끝난 줄까지의 크기). 없으면 끝까지. ends[i]는 events[i] 줄이 끝나는 바이트 위치. */
  private async readEvents(upTo?: number, from = 0): Promise<{ events: AgentEvent[]; ends: number[]; dropped: number }> {
    const events: AgentEvent[] = [];
    const ends: number[] = [];
    let dropped = 0;
    if (upTo === 0) return { events, ends, dropped };
    // 끝까지 읽을 때도 줄바꿈으로 끝난 줄만 이벤트로 본다(반쪽 줄은 아직 쓰는 중이거나 깨진 것).
    for await (const { line, end: offset } of readRawLines(this.eventsFile, from, upTo)) {
      if (!line) continue;
      let event: AgentEvent;
      try {
        event = JSON.parse(line) as AgentEvent;
      } catch {
        continue; // 쓰는 도중 끊긴 줄
      }
      if (event.eventId.includes(LOOPED)) dropped += 1;
      else {
        events.push(event);
        ends.push(offset);
      }
    }
    return { events, ends, dropped };
  }

  /**
   * 로그를 줄여 다시 쓴다. 잠금 안에서만 부른다. readSize(끝난 줄까지의 크기) 뒤의 반쪽 줄은
   * 문자열로 바꾸지 않고 원래 바이트 그대로 이어 붙인다(한글처럼 여러 바이트 글자가 중간에서 끊겨도 깨지지 않게).
   */
  private async rewriteEvents(events: AgentEvent[], readSize: number): Promise<number> {
    const body = Buffer.from(events.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
    const current = await fs.readFile(this.eventsFile).catch(() => Buffer.alloc(0));
    const tail = current.length > readSize ? current.subarray(readSize) : Buffer.alloc(0);
    await writeFileAtomic(this.eventsFile, Buffer.concat([body, tail]));
    return body.length;
  }

  /**
   * 디스크의 실행 기록만 그대로 읽는다(로그 반영 없음). 다른 창이 막 시작한 실행은 이벤트가 아니라
   * runs.json에 바로 저장되므로, 이 창의 메모리에 아직 없는 실행을 확인할 때 쓴다.
   */
  async peekRuns(): Promise<RunsState['runs']> {
    try {
      return (JSON.parse((await readTextIfExists(this.runsFile)) ?? '{}') as Partial<RunsState>).runs ?? [];
    } catch {
      return [];
    }
  }

  /** 실행 기록과 마지막으로 적용한 이벤트만 쓴다. 처리한 이벤트 ID 목록은 쓰지 않는다(예전에는 이것 때문에 파일이 커졌다). */
  async saveRuns(state: RunsState): Promise<void> {
    await writeFileAtomic(
      this.runsFile,
      toJson({
        runs: state.runs,
        ...(state.lastEventId ? { lastEventId: state.lastEventId } : {}),
        ...(state.lastEventId && state.lastEventOffset !== undefined ? { lastEventOffset: state.lastEventOffset } : {}),
      }),
    );
  }

  /**
   * 이벤트를 로그 끝에 덧붙이고, 그 줄이 끝나는 바이트 위치(적용 경계)를 돌려준다.
   * foreign: 이 저장소가 마지막으로 읽거나 쓴 뒤 다른 창이 덧붙인 이벤트. 내 이벤트보다 먼저 반영해야
   * 내가 저장하는 경계가 반영하지 않은 이벤트를 건너뛰지 않는다.
   */
  async appendEvent(event: AgentEvent): Promise<{ end: number; foreign: AgentEvent[] }> {
    await fs.mkdir(this.localDir, { recursive: true });
    return withFileLock(this.eventsLock, async () => {
      const line = `${JSON.stringify(event)}\n`;
      const stat = await fs.stat(this.eventsFile).catch(() => undefined);
      const size = stat?.size ?? 0;
      const complete = await completeLinesSize(this.eventsFile);
      const foreign = await this.readSincePos(stat?.ino, complete);
      // 끝이 반쪽 줄(쓰던 쪽이 죽음)이면 새 줄이 거기에 붙지 않게 줄바꿈부터 넣는다.
      const prefix = size > complete ? '\n' : '';
      await fs.appendFile(this.eventsFile, prefix + line, 'utf8');
      const end = size + Buffer.byteLength(prefix + line, 'utf8');
      const ino = stat?.ino ?? (await fs.stat(this.eventsFile)).ino;
      this.pos = { ino, offset: end, lastEventId: event.eventId };
      return { end, foreign };
    });
  }

  /** 이 저장소가 로그에서 마지막으로 본 위치. 같은 파일(inode)이면 그 뒤만 읽고, 다른 창이 로그를 다시 썼으면 ID로 찾는다. */
  private pos?: { ino: number; offset: number; lastEventId?: string };

  private async readSincePos(ino: number | undefined, complete: number): Promise<AgentEvent[]> {
    const pos = this.pos;
    if (!pos || ino === undefined) return [];
    if (pos.ino === ino && pos.offset <= complete) return (await this.readEvents(complete, pos.offset)).events;
    // 로그가 다시 쓰였다(새 inode). 줄인 로그에서 ID는 한 번만 나오므로 내가 마지막으로 본 이벤트 뒤를 읽는다.
    const all = await this.readEvents(complete);
    const at = pos.lastEventId ? boundaryIndex(all.events, all.ends, pos.lastEventId) : -1;
    return at >= 0 ? all.events.slice(at + 1) : all.events;
  }

  private get eventsLock(): string {
    return path.join(this.localDir, 'events.jsonl.lock');
  }

  async loadSessions(): Promise<SessionBindings> {
    const text = await readTextIfExists(this.sessionsFile);
    return text ? (JSON.parse(text) as SessionBindings) : {};
  }

  async saveSessions(bindings: SessionBindings): Promise<void> {
    await writeFileAtomic(this.sessionsFile, toJson(bindings));
  }

  /** 카드 ID → 사용자가 카드를 마지막으로 연 시각. 끝난 실행을 아직 안 봤는지 가린다. */
  async loadSeen(): Promise<Record<string, string>> {
    const text = await readTextIfExists(path.join(this.localDir, 'seen.json'));
    return text ? (JSON.parse(text) as Record<string, string>) : {};
  }

  async saveSeen(seen: Record<string, string>): Promise<void> {
    await writeFileAtomic(path.join(this.localDir, 'seen.json'), toJson(seen));
  }

  async loadUnlinked(): Promise<UnlinkedSession[]> {
    const text = await readTextIfExists(this.unlinkedFile);
    return text ? (JSON.parse(text) as UnlinkedSession[]) : [];
  }

  async saveUnlinked(list: UnlinkedSession[]): Promise<void> {
    await writeFileAtomic(this.unlinkedFile, toJson(list));
  }

  /** Hook 스크립트가 남긴 파일을 받은 순서대로 읽는다. */
  async readInbox(): Promise<InboxItem[]> {
    let names: string[];
    try {
      names = (await fs.readdir(this.inboxDir)).filter((n) => n.endsWith('.json')).sort();
    } catch {
      return [];
    }
    const items: InboxItem[] = [];
    for (const name of names) {
      const file = path.join(this.inboxDir, name);
      try {
        const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Omit<InboxItem, 'file'>;
        items.push({ ...raw, file });
      } catch {
        await fs.rm(file, { force: true });
      }
    }
    return items;
  }

  async removeInbox(item: InboxItem): Promise<void> {
    await fs.rm(item.file, { force: true });
  }
}
