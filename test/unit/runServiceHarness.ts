// RunService 테스트들이 함께 쓰는 가짜 보드·임시 저장소·도우미.
// 테스트 파일을 나눠 병렬로 돌리려고 runService.test.ts에서 옮겼다.

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import { progressOf } from '../../src/core/checklist';
import type { RunRecord } from '../../src/core/runs';
import { moveCard } from '../../src/core/status';
import type { Card, Role } from '../../src/core/types';
import { RunService, type BoardAccess } from '../../src/runner/runService';
import { RunStore } from '../../src/runner/runStore';
import { SqliteRunStore } from '../../src/runner/sqliteRunStore';
import { translate } from '../../src/shared/i18n';
import type { ToWebview } from '../../src/shared/protocol';
import { BoardRepository } from '../../src/storage/repository';
import { stub } from '../stubs/vscode';
export const FAKE = path.resolve('test/fixtures/fake-agent.mjs');
/** 이 기기에 Cursor CLI가 있어도 테스트에서는 없는 것으로 본다. */
export const NO_CLI = path.resolve('test/fixtures/no-such-cli');

/** 테스트용 중지 대기. 가짜 에이전트는 중지 신호를 받으면 바로 끝나므로 짧게 둔다. */
export const STOP_TIMEOUT_SEC = 0.5;
/** slowstop 모드의 가짜 에이전트가 중지 신호 뒤 끝나기까지의 시간. 중지 대기보다 길어야 한다. */
process.env.FAKE_SLOWSTOP_MS = '1000';

export class FakeBoard implements BoardAccess {
  readonly cards = new Map<string, Card>();
  readonly posted: ToWebview[] = [];
  maxReviewIterations = 2;
  readonly locale = 'en' as const;
  constructor(readonly repo: BoardRepository) {}
  get root() {
    return this.repo.root;
  }
  t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate('en', key, params);
  getCard = (id: string) => this.cards.get(id);
  allCards = () => [...this.cards.values()];
  saveCard = async (card: Card) => {
    if (!this.staleNewCards || this.cards.has(card.id)) this.cards.set(card.id, card);
    await this.repo.saveCard(card);
  };
  progress = async (id: string) => progressOf(await this.repo.readTaskDoc(id, 'plan'));
  enabled: ('claude' | 'codex' | 'cursor')[] = ['claude', 'codex', 'cursor'];
  settings = () => ({ maxReviewIterations: this.maxReviewIterations, stopTimeoutSec: STOP_TIMEOUT_SEC, defaultAutoReview: false });
  enabledTools = () => this.enabled;
  sharedDocs = () => [];
  taskDocPath = (id: string, doc: 'intent' | 'spec' | 'plan') => this.repo.taskDocPath(id, doc);
  moveByUser = async (id: string, to: Card['status']) => {
    const r = moveCard(this.cards.get(id)!, to, { now: new Date().toISOString(), hasActiveRun: false });
    await this.saveCard(r.card);
  };
  /** 실제 보드처럼 새 카드가 다음 reload 전까지 getCard에 보이지 않게 한다. */
  staleNewCards = false;
  createCard = async (title: string) => {
    const order = Math.max(0, ...[...this.cards.values()].map((c) => c.order)) + 1;
    const card = await this.repo.createCard({ title }, order);
    if (!this.staleNewCards) this.cards.set(card.id, card);
    return card;
  };
  refresh = () => undefined;
  post = (msg: ToWebview) => void this.posted.push(msg);
}

export let tmp: string;
export let state: string;
export let repo: BoardRepository;
export let board: FakeBoard;
export let service: RunService;

export async function waitFor<T>(fn: () => T | Promise<T>, timeout = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * 테스트가 쓰는 실행 기록 저장소. AB_STORE=sqlite면 7단계 SQLite 저장소로 같은 테스트를 돌린다
 * (기본은 기존 JSON 저장소. JSON 파일을 직접 다루는 몇몇 테스트는 JSON에서만 의미가 있다).
 */
export function makeStore(localDir: string): RunStore {
  return process.env.AB_STORE === 'sqlite' ? new SqliteRunStore(localDir) : new RunStore(localDir);
}

/** 다른 창이 디스크에 남긴 실행 기록을 흉내 낸다(이 창의 메모리는 그대로). 저장소 종류에 맞게 쓴다 */
export async function setDiskRuns(runs: RunRecord[]): Promise<void> {
  if (process.env.AB_STORE !== 'sqlite') {
    await fs.writeFile(path.join(repo.localDir, 'runs.json'), JSON.stringify({ runs }));
    return;
  }
  const other = new SqliteRunStore(repo.localDir);
  try {
    const current = await other.loadRuns();
    await other.saveRuns({ ...current, runs });
  } finally {
    other.close();
  }
}

export async function runsOf(cardId: string): Promise<RunRecord[]> {
  const store = makeStore(repo.localDir);
  try {
    return (await store.loadRuns()).runs.filter((r) => r.cardId === cardId);
  } finally {
    if (store instanceof SqliteRunStore) store.close();
  }
}

export async function newCard(agents: Partial<Record<Role, 'claude'>>, plan = '- [ ] one\n'): Promise<Card> {
  const card = await repo.createCard({ title: 'Login' }, 1);
  const withAgents: Card = {
    ...card,
    agents: Object.fromEntries(Object.entries(agents).map(([r, tool]) => [r, { tool }])),
  };
  await board.saveCard(withAgents);
  await repo.writeTaskDoc(card.id, 'plan', plan);
  return withAgents;
}

let templateDir: string;
let template: string;

beforeAll(async () => {
  templateDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-svc-tpl-')));
  template = path.join(templateDir, 'repo');
  await fs.mkdir(template);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: template });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  await fs.writeFile(path.join(template, 'README.md'), 'x');
  git('add', '.');
  git('commit', '-qm', 'init');
});

afterAll(async () => {
  await fs.rm(templateDir, { recursive: true, force: true });
});

// 이 파일을 불러온 테스트 파일마다, 테스트 하나에 새 임시 저장소와 RunService를 만든다.
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-board-svc-')));
  const root = path.join(tmp, 'repo');
  state = path.join(tmp, 'fake');
  // 커밋 하나 있는 저장소를 파일마다 한 번 만들어 두고 복사한다. git 명령을 테스트마다 부르지 않는다.
  await fs.cp(template, root, { recursive: true });
  await fs.mkdir(state);
  await fs.writeFile(path.join(state, 'verdicts.json'), '[]');
  process.env.FAKE_STATE = state;
  repo = new BoardRepository(root, 'en');
  await repo.init();
  board = new FakeBoard(repo);
  service = new RunService(board, makeStore(repo.localDir), path.resolve('dist/hook.js'), () => ({ claude: FAKE, cursor: NO_CLI }));
  await service.init();
  stub.answers = [];
  stub.messages = [];
  stub.commands.clear();
  stub.executed = [];
  stub.terminals = [];
});

afterEach(async () => {
  service.dispose();
  // 회차 종료 후 정리 작업이 남아 있을 수 있어 삭제를 재시도한다.
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

