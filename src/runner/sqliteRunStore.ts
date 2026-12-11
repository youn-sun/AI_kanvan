// 7단계: 실행 기록을 SQLite(.agent-board/local/board.db)에 둔다. Node 내장 node:sqlite를 쓴다(따로 설치하는 모듈 없음).
//
// JSON 저장소(runs.json + events.jsonl)는 창마다 실행 기록 전체를 덮어써서, 다른 창의 변경을 모르는 창이 저장하면
// 그 변경이 사라질 수 있었다(2단계에서 남긴 한계). 여기서는:
// - 실행 기록을 회차마다 한 행으로 두고, 이 창이 바꾼 회차만 쓴다. 바꾸지 않은 회차는 다른 창의 최신 내용을 그대로 둔다.
// - 이벤트는 순번(seq)이 붙은 표에 쌓는다. 덧붙일 때 같은 트랜잭션 안에서 이 창이 아직 못 본 이벤트를 함께 돌려준다.
// - 불러올 때는 마지막으로 반영한 순번(applied_seq) 뒤의 이벤트만 다시 적용한다.
// 실행 폴더·Hook inbox·세션 연결 같은 다른 파일은 기존 RunStore 그대로 쓴다.
// node:sqlite가 없는 환경(오래된 에디터)에서는 openRunStore가 기존 JSON 저장소를 돌려준다.

import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { SEEN_LIMIT, replay, type AgentEvent, type RunRecord, type RunsState } from '../core/runs';
import { EVENT_RETENTION_MS, RunStore } from './runStore';

interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

/** node:sqlite를 불러온다. 없으면 undefined(그때는 JSON 저장소를 쓴다) */
function sqliteModule(): { DatabaseSync: new (file: string) => Database } | undefined {
  try {
    // 번들러가 이 모듈을 묶거나 이름을 바꾸지 않게 실행 중에 불러온다.
    return createRequire(__filename)('node:sqlite') as { DatabaseSync: new (file: string) => Database };
  } catch {
    return undefined;
  }
}

/** 이 환경에서 SQLite 저장소를 쓸 수 있는지 */
export function sqliteAvailable(): boolean {
  return !!sqliteModule();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (card TEXT NOT NULL, run TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (card, run));
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

const key = (r: RunRecord) => `${r.cardId}\0${r.runId}`;

export class SqliteRunStore extends RunStore {
  private db?: Database;
  /** 이 창이 마지막으로 본 이벤트 순번. 덧붙일 때 그 뒤의 다른 창 이벤트를 함께 받는다 */
  private lastSeq = 0;
  /** 이 창이 마지막으로 읽거나 쓴 회차 내용. 저장할 때 바뀐 회차만 쓰는 데 쓴다 */
  private readonly written = new Map<string, string>();

  get dbFile(): string {
    return path.join(this.localDir, 'board.db');
  }

  private async open(): Promise<Database> {
    if (this.db) return this.db;
    const mod = sqliteModule();
    if (!mod) throw new Error('node:sqlite is not available');
    await fs.mkdir(this.localDir, { recursive: true });
    const db = new mod.DatabaseSync(this.dbFile);
    // 여러 창이 같은 파일을 쓴다: WAL로 읽기와 쓰기가 서로 막지 않게 하고, 잠겨 있으면 기다린다.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 15000; PRAGMA synchronous = NORMAL;');
    db.exec(SCHEMA);
    this.db = db;
    return db;
  }

  /** 쓰기 트랜잭션. 시작할 때 쓰기 잠금을 잡아(IMMEDIATE) 읽은 내용과 쓰는 내용 사이에 다른 창이 끼어들지 않게 한다 */
  private tx<T>(db: Database, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  private meta(db: Database, k: string): string | undefined {
    return (db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined)?.v;
  }

  private setMeta(db: Database, k: string, v: string): void {
    db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }

  /** 처음 열 때 기존 JSON 기록(runs.json + events.jsonl)을 옮긴다. 옮긴 파일은 .migrated로 이름을 바꿔 남긴다 */
  private async migrate(db: Database): Promise<void> {
    if (this.meta(db, 'migrated')) return;
    const runsJson = path.join(this.localDir, 'runs.json');
    const eventsJsonl = path.join(this.localDir, 'events.jsonl');
    const hasLegacy = (await fs.stat(runsJson).catch(() => undefined)) || (await fs.stat(eventsJsonl).catch(() => undefined));
    const legacy = hasLegacy ? await super.loadRuns() : undefined;
    const events = hasLegacy ? await super.loadEvents() : [];
    // 이번에 옮기기를 실제로 기록한 창만 기존 파일 이름을 바꾼다(진 창이 이긴 창의 백업을 덮지 않게).
    const won = this.tx(db, () => {
      if (this.meta(db, 'migrated')) return false; // 다른 창이 먼저 옮겼다
      const upsert = db.prepare('INSERT OR REPLACE INTO runs (card, run, body) VALUES (?, ?, ?)');
      for (const r of legacy?.runs ?? []) upsert.run(r.cardId, r.runId, JSON.stringify(r));
      const insert = db.prepare('INSERT OR IGNORE INTO events (id, at, body) VALUES (?, ?, ?)');
      for (const e of events) insert.run(e.eventId, e.occurredAt, JSON.stringify(e));
      // 반영된 것으로 치는 건 가져온 스냅숏에 반영된 마지막 이벤트(legacy.lastEventId)까지다. 스냅숏을 읽은 뒤
      // 로그에 더 들어온 줄은 회차에 반영되지 않았으므로, 바로 이어지는 loadRuns가 다시 적용하게 순번을 올리지 않는다.
      // 그 이벤트가 표에 없으면 순번을 그대로 둔다.
      const lastSeq = legacy?.lastEventId
        ? (db.prepare('SELECT seq FROM events WHERE id = ?').get(legacy.lastEventId) as { seq: number } | undefined)?.seq
        : undefined;
      if (lastSeq !== undefined) this.setMeta(db, 'applied_seq', String(lastSeq));
      this.setMeta(db, 'migrated', new Date().toISOString());
      return true;
    });
    if (won && hasLegacy) {
      await fs.rename(runsJson, `${runsJson}.migrated`).catch(() => undefined);
      await fs.rename(eventsJsonl, `${eventsJsonl}.migrated`).catch(() => undefined);
    }
  }

  override async loadRuns(): Promise<RunsState> {
    const db = await this.open();
    await this.migrate(db);
    // 이 창이 기억하는 회차 내용과 본 순번은 커밋이 끝난 뒤에만 바꾼다(롤백되면 그대로 둔다).
    const loaded = this.tx(db, () => {
      const runs = (db.prepare('SELECT body FROM runs').all() as { body: string }[]).map((r) => JSON.parse(r.body) as RunRecord);
      const applied = Number(this.meta(db, 'applied_seq') ?? '0');
      const before = (db.prepare('SELECT id FROM events WHERE seq <= ? ORDER BY seq DESC LIMIT ?').all(applied, SEEN_LIMIT) as { id: string }[])
        .map((r) => r.id)
        .reverse();
      const rest = (db.prepare('SELECT seq, body FROM events WHERE seq > ? ORDER BY seq').all(applied) as { seq: number; body: string }[]).map(
        (r) => ({ seq: r.seq, event: JSON.parse(r.body) as AgentEvent }),
      );
      // 반영하지 못한 이벤트(창이 반영 전에 꺼진 경우)를 다시 적용한다.
      let state = replay({ runs, seenEventIds: before }, rest.map((r) => r.event));
      const max = (db.prepare('SELECT MAX(seq) AS m FROM events').get() as { m: number | null }).m ?? 0;
      const lastId = (db.prepare('SELECT id FROM events WHERE seq = ?').get(max) as { id: string } | undefined)?.id;
      if (lastId) state = { ...state, lastEventId: lastId };
      // 다시 적용해 바뀐 회차만 쓴다.
      const original = new Map(runs.map((r) => [key(r), JSON.stringify(r)]));
      const upsert = db.prepare('INSERT OR REPLACE INTO runs (card, run, body) VALUES (?, ?, ?)');
      const bodies = new Map<string, string>();
      for (const r of state.runs) {
        const body = JSON.stringify(r);
        if (original.get(key(r)) !== body) upsert.run(r.cardId, r.runId, body);
        bodies.set(key(r), body);
      }
      this.setMeta(db, 'applied_seq', String(max));
      // 보관 기간이 지난 이벤트를 지운다. 마지막 이벤트는 남긴다(경계).
      db.prepare('DELETE FROM events WHERE at < ? AND seq < ?').run(new Date(Date.now() - EVENT_RETENTION_MS).toISOString(), max);
      return { state, bodies, max };
    });
    this.written.clear();
    for (const [k, body] of loaded.bodies) this.written.set(k, body);
    this.lastSeq = loaded.max;
    return loaded.state;
  }

  override async loadEvents(): Promise<AgentEvent[]> {
    const db = await this.open();
    return (db.prepare('SELECT body FROM events ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as AgentEvent);
  }

  override async peekRuns(): Promise<RunsState['runs']> {
    const db = await this.open();
    return (db.prepare('SELECT body FROM runs').all() as { body: string }[]).map((r) => JSON.parse(r.body) as RunRecord);
  }

  /**
   * 이 창이 바꾼 회차만 쓴다. 바꾸지 않은 회차는 쓰지 않으므로, 다른 창이 그 회차를 끝냈어도 덮어쓰지 않는다.
   * 이 창이 반영한 이벤트 순번까지 반영된 것으로 기록한다(창마다 다르면 큰 쪽).
   */
  override async saveRuns(state: RunsState): Promise<void> {
    const db = await this.open();
    // 이 창이 기억하는 회차 내용은 커밋이 끝난 뒤에만 바꾼다. 트랜잭션이 롤백되면 맵도 그대로여야
    // 다음 저장이 DB의 옛 행과 비교해 다시 쓴다(맵만 앞서가면 쓰지 않고 넘어가며 반영 순번만 올라간다).
    const wrote = new Map<string, string>();
    const removed: string[] = [];
    this.tx(db, () => {
      const current = db.prepare('SELECT body FROM runs WHERE card = ? AND run = ?');
      const upsert = db.prepare('INSERT OR REPLACE INTO runs (card, run, body) VALUES (?, ?, ?)');
      const remove = db.prepare('DELETE FROM runs WHERE card = ? AND run = ?');
      /** DB의 지금 행이 이 창이 마지막으로 본 값과 같은지(없던 행은 지금도 없어야 한다). 다르면 다른 창이 그사이 바꿨다 */
      const unchanged = (card: string, run: string, k: string) =>
        ((current.get(card, run) as { body: string } | undefined)?.body ?? undefined) === this.written.get(k);
      let skipped = false;
      const present = new Set<string>();
      for (const r of state.runs) {
        const k = key(r);
        present.add(k);
        const body = JSON.stringify(r);
        if (this.written.get(k) === body) continue;
        // 다른 창이 그사이 이 회차를 바꿨으면 덮어쓰지 않는다(예: 다른 창의 ended를 이 창의 옛 running이 덮지 않게).
        // 이 창의 변경은 이벤트로 남아 있으므로 다음 불러오기에서 다시 맞춰진다.
        if (!unchanged(r.cardId, r.runId, k)) {
          skipped = true;
          continue;
        }
        upsert.run(r.cardId, r.runId, body);
        wrote.set(k, body);
      }
      // 이 창이 알던 회차가 상태에서 빠졌으면(카드 삭제 등) 지운다. 그사이 다른 창이 바꾼 회차와 이 창이 모르는 회차는 건드리지 않는다.
      for (const k of [...this.written.keys()]) {
        if (present.has(k)) continue;
        const [card, run] = k.split('\0') as [string, string];
        if (!unchanged(card, run, k)) {
          skipped = true;
          continue;
        }
        remove.run(card, run);
        removed.push(k);
      }
      // 반영 순번은 이 상태에 실제로 반영된 마지막 이벤트(state.lastEventId)까지만 올린다. 덧붙이기만 하고 반영하지 못한
      // 이벤트를 반영된 것으로 남기지 않게 한다. 쓰지 못한 회차가 있으면 올리지 않는다(다음 불러오기가 다시 적용하게).
      if (!skipped && state.lastEventId) {
        const seq = (db.prepare('SELECT seq FROM events WHERE id = ?').get(state.lastEventId) as { seq: number } | undefined)?.seq;
        const applied = Number(this.meta(db, 'applied_seq') ?? '0');
        if (seq !== undefined && seq > applied) this.setMeta(db, 'applied_seq', String(seq));
      }
    });
    for (const [k, body] of wrote) this.written.set(k, body);
    for (const k of removed) this.written.delete(k);
  }

  /**
   * 이벤트를 덧붙이고 그 순번을 돌려준다. foreign: 이 창이 마지막으로 본 뒤 다른 창이 덧붙인 이벤트.
   * 내 이벤트보다 먼저 반영해야 한다. 같은 ID가 이미 있으면 다시 넣지 않는다.
   */
  override async appendEvent(event: AgentEvent): Promise<{ end: number; foreign: AgentEvent[] }> {
    const db = await this.open();
    const res = this.tx(db, () => {
      const foreign = (db.prepare('SELECT seq, body FROM events WHERE seq > ? ORDER BY seq').all(this.lastSeq) as { seq: number; body: string }[]).map(
        (r) => JSON.parse(r.body) as AgentEvent,
      );
      db.prepare('INSERT OR IGNORE INTO events (id, at, body) VALUES (?, ?, ?)').run(event.eventId, event.occurredAt, JSON.stringify(event));
      const end = (db.prepare('SELECT seq FROM events WHERE id = ?').get(event.eventId) as { seq: number }).seq;
      const max = (db.prepare('SELECT MAX(seq) AS m FROM events').get() as { m: number | null }).m ?? 0;
      // 내 이벤트가 이미 있었다면(다른 창이 같은 Hook 이벤트를 먼저 넣음) foreign에도 들어 있다. 호출하는 쪽이 ID로 거른다.
      return { end, max, foreign: foreign.filter((e) => e.eventId !== event.eventId) };
    });
    // 본 순번은 커밋이 끝난 뒤에만 올린다(롤백되면 다음 덧붙이기가 같은 다른 창 이벤트를 다시 받는다).
    this.lastSeq = res.max;
    return { end: res.end, foreign: res.foreign };
  }

  /** 파일을 닫는다(확장 종료) */
  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}

/** 이 환경에 맞는 저장소: node:sqlite가 있으면 SQLite, 없으면 기존 JSON */
export function openRunStore(localDir: string): RunStore {
  return sqliteAvailable() ? new SqliteRunStore(localDir) : new RunStore(localDir);
}
