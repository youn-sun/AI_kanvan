// 오케스트레이션 명령줄 진입점 (dist/orchestra.js). VS Code 명령도 터미널에서 이 파일을 실행한다.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { ADAPTERS } from '../adapters';
import type { ToolId } from '../core/types';
import { findBinary } from '../runner/tools';
import { CliAgent, OpenAIAgent, type Agent } from './agents';
import { loadConfig, mergeConfig, parseArgs, USAGE, type OrchestraConfig } from './config';
import { runOrchestra } from './orchestrator';
import type { CardContext } from './prompts';
import { Transcript, type Turn } from './transcript';
import { GitWorkspace } from './workspace';

const TOOL_LABEL: Record<ToolId, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' };
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const SPEAKER_COLOR = { user: 37, orchestrator: 90, gpt: 32, cursor: 36, coder: 35 } as const;

/** VS Code 설정 agentBoard.toolPaths를 확장이 환경 변수로 넘긴다. */
function toolPaths(): Partial<Record<ToolId, string>> {
  try {
    return JSON.parse(process.env.AGENT_BOARD_TOOL_PATHS ?? '{}') as Partial<Record<ToolId, string>>;
  } catch {
    return {};
  }
}

function runId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function loadCard(root: string, id: string): Promise<CardContext> {
  const dir = path.join(root, '.agent-board', 'tasks', id);
  const card = JSON.parse(await fs.readFile(path.join(dir, 'card.json'), 'utf8').catch(() => {
    throw new Error(`card ${id} not found in ${dir}`);
  })) as { title?: string };
  const docs = { intent: path.join(dir, 'intent.md'), spec: path.join(dir, 'spec.md'), plan: path.join(dir, 'plan.md') };
  const read = (f: string) => fs.readFile(f, 'utf8').catch(() => undefined);
  return { id, title: card.title ?? id, docs, contents: { intent: await read(docs.intent), spec: await read(docs.spec), plan: await read(docs.plan) } };
}

async function cliAgent(id: 'gpt' | 'cursor' | 'coder', tool: ToolId, cwd: string, logDir: string, readOnly: boolean, options: Record<string, string>): Promise<Agent> {
  const adapter = ADAPTERS[tool];
  const binary = await findBinary(adapter, toolPaths()[tool]);
  if (!binary) throw new Error(`${TOOL_LABEL[tool]} CLI not found (looked for ${adapter.binaries.join(', ')})`);
  const role = id === 'gpt' ? 'GPT' : id === 'cursor' ? 'Cursor' : 'Coder';
  return new CliAgent({ id, label: `${role} (${TOOL_LABEL[tool]})`, adapter, binary, cwd, readOnly, options, logDir });
}

/** 설정대로 참여자를 만든다. 자문자를 못 만들면 알리고 뺀다. */
async function buildAgents(cfg: OrchestraConfig, cwd: string, logDir: string, warn: (m: string) => void) {
  const agents: { gpt?: Agent; cursor?: Agent; coder?: Agent } = {};
  const model = (m: string | undefined): Record<string, string> => (m ? { model: m } : {});
  if (cfg.gpt.backend === 'openai') {
    const apiKey = process.env.OPENAI_API_KEY;
    const gptModel = cfg.gpt.model ?? process.env.OPENAI_MODEL;
    if (!apiKey) warn('GPT skipped: OPENAI_API_KEY is not set');
    else if (!gptModel) warn('GPT skipped: set --gpt-model or OPENAI_MODEL');
    else agents.gpt = new OpenAIAgent({ id: 'gpt', label: `GPT (${gptModel})`, apiKey, model: gptModel, baseUrl: cfg.gpt.baseUrl ?? process.env.OPENAI_BASE_URL });
  } else if (cfg.gpt.backend === 'codex') {
    agents.gpt = await cliAgent('gpt', 'codex', cwd, logDir, true, model(cfg.gpt.model)).catch((e: Error) => (warn(`GPT skipped: ${e.message}`), undefined));
  }
  if (cfg.cursor.enabled) {
    agents.cursor = await cliAgent('cursor', 'cursor', cwd, logDir, true, { ...model(cfg.cursor.model), mode: cfg.cursor.mode }).catch(
      (e: Error) => (warn(`Cursor skipped: ${e.message}`), undefined),
    );
  }
  agents.coder = await cliAgent('coder', cfg.coder.tool, cwd, logDir, false, cfg.coder.options);
  return agents as { gpt?: Agent; cursor?: Agent; coder: Agent };
}

function printTurn(t: Turn): void {
  const who = paint(SPEAKER_COLOR[t.from], t.from.toUpperCase()) + (t.to ? paint(90, ` → ${t.to}`) : '');
  const head = `${paint(90, t.at.slice(11, 19))} ${paint(1, `[${t.phase}]`)} ${who}`;
  if (t.note) return void console.log(`${head} ${paint(33, t.text)}`);
  // 오케스트레이터가 보낸 지시문은 길어서 첫 줄만 보인다. 전체는 transcript.md에 있다.
  const body = t.from === 'orchestrator' && t.phase !== 'brief' ? `${t.text.split('\n')[0]} …` : t.text;
  console.log(`${head}\n${body}\n`);
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv, process.cwd());
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const request = (args.requestFile ? await fs.readFile(path.resolve(args.requestFile), 'utf8') : (args.request ?? (await readStdin()))).trim();
  if (!request) {
    console.error(USAGE);
    return 2;
  }
  const cwd = args.cwd;
  const cfg = mergeConfig(await loadConfig(cwd), args.file);
  const card = args.card ? await loadCard(cwd, args.card) : undefined;
  const id = runId();
  const dir = path.join(cwd, '.agent-board', 'local', 'orchestra', `${id}${card ? `-${card.id}` : ''}`);
  const warn = (m: string) => console.error(paint(33, `! ${m}`));

  const agents = await buildAgents(cfg, cwd, path.join(dir, 'logs'), warn);
  const names = [agents.gpt?.label, agents.cursor?.label].filter(Boolean).join(' + ') || '(none)';
  console.log(paint(1, `Orchestra ${id}`));
  console.log(`  advisors: ${names}\n  coder:    ${agents.coder.label}\n  saved in: ${dir}\n`);

  const controller = new AbortController();
  process.once('SIGINT', () => {
    warn('stopping… (press Ctrl+C again to force)');
    controller.abort();
    process.once('SIGINT', () => process.exit(130));
  });

  const transcript = new Transcript(dir, { id, request, cwd, cardId: card?.id }, printTurn);
  const result = await runOrchestra({ request, card, agents, workspace: new GitWorkspace(cwd, ['.agent-board/local']), transcript, settings: cfg.settings, signal: controller.signal });

  const mark = { passed: 32, not_reviewed: 33, changes_left: 33, failed: 31, aborted: 31, running: 90 }[result.outcome];
  console.log(paint(1, paint(mark, `\n■ ${result.outcome}`)));
  if (result.changes.length) console.log(`  changed: ${result.changes.join(', ')}`);
  for (const { by, finding } of result.findings) console.log(`  - [${by}] ${finding.file ? `${finding.file}: ` : ''}${finding.message}`);
  if (result.error) console.log(`  error: ${result.error}`);
  console.log(`  transcript: ${path.join(dir, 'transcript.md')}`);
  return result.outcome === 'passed' || result.outcome === 'not_reviewed' ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: Error) => {
      console.error(`orchestra: ${err.message}`);
      process.exit(2);
    },
  );
}
