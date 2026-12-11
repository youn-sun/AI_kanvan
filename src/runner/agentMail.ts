// 8단계: 에이전트 협업 메시지함의 전달 기록. 채팅 밖(카드 실행·터미널) 세션으로 보내는 메시지 한 통을
// board.db의 mail 표에 두고, 기존 Hook outbox로 한 번만 넣는다. 줄 해석과 받는 세션 고르기는 orchestra/inbox.ts가 한다.
//
// - 하나의 행은 목적지(도구 + 세션) 하나만 가진다.
// - 한 번만 전달: pending인 행을 sending으로 바꾼 창만 outbox에 쓰고, 쓴 뒤 delivered로 바꾼다.
//   outbox 쓰기에 실패하면 pending으로 되돌린다. 다른 창은 sending·delivered 행을 다시 쓰지 않는다.
// - sending으로 바꾼 뒤 창이 죽으면 그 행은 멈춘다. 오래(STALE_SENDING_MS) sending인 행은 다시 맡을 수 있다.
//   죽은 창이 outbox에 이미 썼다면 push가 행 id로 알아보고 다시 쓰지 않는다. 아직 outbox에 있으면 그 파일 이름으로,
//   Hook이 이미 가져갔으면 Hook이 남긴 taken/<id>로 안다(outbox.ts). 다시 보내기는 채팅을 열 때 한다(chatPanel.retryMail).
// 채팅 프롬프트에는 이 글을 붙이지 않는다(같은 내용이 두 통로로 두 번 가지 않게).

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ToolId } from '../core/types';

/** 이보다 오래 sending인 행은 맡은 창이 죽은 것으로 보고 다시 맡는다 */
export const STALE_SENDING_MS = 2 * 60_000;

export type MailStatus = 'pending' | 'sending' | 'delivered' | 'failed';

export interface MailRow {
  id: string;
  tool: ToolId;
  sessionId: string;
  /** outbox에 그대로 넣을 글 */
  text: string;
  from: string;
  status: MailStatus;
  error?: string;
}

interface Statement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

function sqlite(): { DatabaseSync: new (file: string) => Database } | undefined {
  try {
    return createRequire(__filename)('node:sqlite') as { DatabaseSync: new (file: string) => Database };
  } catch {
    return undefined;
  }
}

/** mail 표(board.db). 이름을 inbox로 하지 않는다: .agent-board/local/inbox는 Hook 이벤트 폴더다 */
const SCHEMA = `CREATE TABLE IF NOT EXISTS mail (
  id TEXT PRIMARY KEY, tool TEXT NOT NULL, session_id TEXT NOT NULL, body TEXT NOT NULL, from_agent TEXT NOT NULL,
  status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`;

export class AgentMail {
  private db?: Database;

  constructor(private readonly localDir: string) {}

  static available(): boolean {
    return !!sqlite();
  }

  private async open(): Promise<Database> {
    if (this.db) return this.db;
    const mod = sqlite();
    if (!mod) throw new Error('node:sqlite is not available');
    await fs.mkdir(this.localDir, { recursive: true });
    const db = new mod.DatabaseSync(path.join(this.localDir, 'board.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 15000;');
    db.exec(SCHEMA);
    this.db = db;
    return db;
  }

  /** 메시지를 남긴다(pending). 행 ID를 돌려준다 */
  async enqueue(m: { tool: ToolId; sessionId: string; text: string; from: string }): Promise<string> {
    const db = await this.open();
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO mail (id, tool, session_id, body, from_agent, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, m.tool, m.sessionId, m.text, m.from, 'pending', now, now,
    );
    return id;
  }

  /**
   * pending인 행(또는 맡은 창이 죽어 오래 멈춘 sending 행)을 이 창이 맡아 outbox에 쓰고 delivered로 바꾼다.
   * 다른 창이 이미 맡았거나 전달했으면 아무것도 하지 않고 그 상태를 돌려준다. 쓰기에 실패하면 pending으로 되돌리고 오류를 던진다.
   */
  async deliver(id: string, push: (tool: ToolId, sessionId: string, text: string, id: string) => Promise<unknown>, now = () => Date.now()): Promise<MailStatus> {
    const db = await this.open();
    const iso = () => new Date(now()).toISOString();
    const stale = new Date(now() - STALE_SENDING_MS).toISOString();
    const claimed =
      Number(
        db
          .prepare("UPDATE mail SET status = 'sending', updated_at = ? WHERE id = ? AND (status = 'pending' OR (status = 'sending' AND updated_at < ?))")
          .run(iso(), id, stale).changes,
      ) === 1;
    const row = await this.get(id);
    if (!row) throw new Error(`no such message: ${id}`);
    if (!claimed) return row.status;
    try {
      await push(row.tool, row.sessionId, row.text, row.id);
    } catch (err) {
      db.prepare("UPDATE mail SET status = 'pending', error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run((err as Error).message, iso(), id);
      throw err;
    }
    db.prepare("UPDATE mail SET status = 'delivered', error = NULL, updated_at = ? WHERE id = ? AND status = 'sending'").run(iso(), id);
    return 'delivered';
  }

  /** 다시 보낼 행: pending, 또는 맡은 창이 죽어 오래 멈춘 sending. 오래된 것부터 */
  async unfinished(now = () => Date.now()): Promise<string[]> {
    const db = await this.open();
    const stale = new Date(now() - STALE_SENDING_MS).toISOString();
    const rows = db
      .prepare("SELECT id FROM mail WHERE status = 'pending' OR (status = 'sending' AND updated_at < ?) ORDER BY created_at")
      .all(stale) as { id: string }[];
    return rows.map((r) => r.id);
  }

  async get(id: string): Promise<MailRow | undefined> {
    const db = await this.open();
    const r = db.prepare('SELECT id, tool, session_id, body, from_agent, status, error FROM mail WHERE id = ?').get(id) as
      | { id: string; tool: ToolId; session_id: string; body: string; from_agent: string; status: MailStatus; error: string | null }
      | undefined;
    return r && { id: r.id, tool: r.tool, sessionId: r.session_id, text: r.body, from: r.from_agent, status: r.status, ...(r.error ? { error: r.error } : {}) };
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }
}
