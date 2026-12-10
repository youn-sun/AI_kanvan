// 오케스트레이션 설정: .agent-board/orchestra.json(팀 공유) + 명령줄 옵션 + 환경 변수(비밀 값).
// API 키는 파일에 두지 않고 환경 변수로만 받는다.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { TOOL_IDS, type ToolId } from '../core/types';
import { DEFAULT_SETTINGS, type OrchestraSettings } from './orchestrator';

export type GptBackend = 'codex' | 'openai' | 'off';

export interface OrchestraConfig {
  gpt: { backend: GptBackend; model?: string; baseUrl?: string };
  cursor: { enabled: boolean; model?: string; mode: 'ask' | 'plan' };
  coder: { tool: ToolId; options: Record<string, string> };
  settings: OrchestraSettings;
}

export const CONFIG_FILE = path.join('.agent-board', 'orchestra.json');

export const DEFAULT_CONFIG: OrchestraConfig = {
  gpt: { backend: 'codex' },
  cursor: { enabled: true, mode: 'ask' },
  coder: { tool: 'claude', options: {} },
  settings: DEFAULT_SETTINGS,
};

interface FileConfig {
  gpt?: { backend?: string; model?: string; baseUrl?: string };
  cursor?: { enabled?: boolean; model?: string; mode?: string };
  coder?: { tool?: string; model?: string; [key: string]: unknown };
  rounds?: number;
  maxFixes?: number;
  review?: boolean;
  consultTimeoutMin?: number;
  coderTimeoutMin?: number;
  retries?: number;
}

const num = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined);

/** 파일 값을 기본값 위에 얹는다. 잘못된 값은 무시한다. */
export function mergeConfig(base: OrchestraConfig, f: FileConfig): OrchestraConfig {
  const backend = ['codex', 'openai', 'off'].includes(String(f.gpt?.backend)) ? (f.gpt!.backend as GptBackend) : base.gpt.backend;
  const tool = (TOOL_IDS as readonly string[]).includes(String(f.coder?.tool)) ? (f.coder!.tool as ToolId) : base.coder.tool;
  const coderOptions = { ...base.coder.options };
  for (const [k, v] of Object.entries(f.coder ?? {})) if (k !== 'tool' && typeof v === 'string') coderOptions[k] = v;
  const min = (v: unknown, fallback: number) => (num(v, 1, 24 * 60) ?? fallback / 60_000) * 60_000;
  return {
    gpt: { backend, model: f.gpt?.model ?? base.gpt.model, baseUrl: f.gpt?.baseUrl ?? base.gpt.baseUrl },
    cursor: {
      enabled: f.cursor?.enabled ?? base.cursor.enabled,
      model: f.cursor?.model ?? base.cursor.model,
      mode: f.cursor?.mode === 'plan' ? 'plan' : f.cursor?.mode === 'ask' ? 'ask' : base.cursor.mode,
    },
    coder: { tool, options: coderOptions },
    settings: {
      ...base.settings,
      rounds: num(f.rounds, 0, 5) ?? base.settings.rounds,
      maxFixes: num(f.maxFixes, 0, 10) ?? base.settings.maxFixes,
      review: f.review ?? base.settings.review,
      consultTimeoutMs: min(f.consultTimeoutMin, base.settings.consultTimeoutMs),
      coderTimeoutMs: min(f.coderTimeoutMin, base.settings.coderTimeoutMs),
      retries: num(f.retries, 0, 5) ?? base.settings.retries,
    },
  };
}

export async function loadConfig(root: string): Promise<OrchestraConfig> {
  try {
    const raw = await fs.readFile(path.join(root, CONFIG_FILE), 'utf8');
    return mergeConfig(DEFAULT_CONFIG, JSON.parse(raw) as FileConfig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_CONFIG;
    throw new Error(`${CONFIG_FILE}: ${(err as Error).message}`);
  }
}

export interface CliArgs {
  request?: string;
  requestFile?: string;
  cwd: string;
  card?: string;
  file: FileConfig;
  help: boolean;
}

/** 명령줄 옵션. 설정 파일과 같은 이름은 파일 값을 덮어쓴다. */
export function parseArgs(argv: string[], cwd: string): CliArgs {
  const out: CliArgs = { cwd, file: {}, help: false };
  const words: string[] = [];
  const f = out.file;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    const int = () => {
      const v = Number(next());
      if (!Number.isFinite(v)) throw new Error(`${a} needs a number`);
      return v;
    };
    switch (a) {
      case '-h':
      case '--help':
        out.help = true;
        break;
      case '--cwd':
        out.cwd = path.resolve(next());
        break;
      case '--card':
        out.card = next();
        break;
      case '-f':
      case '--request-file':
        out.requestFile = next();
        break;
      case '--coder':
        f.coder = { ...f.coder, tool: next() };
        break;
      case '--coder-model':
        f.coder = { ...f.coder, model: next() };
        break;
      case '--gpt':
        f.gpt = { ...f.gpt, backend: next() };
        break;
      case '--no-gpt':
        f.gpt = { ...f.gpt, backend: 'off' };
        break;
      case '--gpt-model':
        f.gpt = { ...f.gpt, model: next() };
        break;
      case '--no-cursor':
        f.cursor = { ...f.cursor, enabled: false };
        break;
      case '--cursor-model':
        f.cursor = { ...f.cursor, model: next() };
        break;
      case '--rounds':
        f.rounds = int();
        break;
      case '--max-fixes':
        f.maxFixes = int();
        break;
      case '--no-review':
        f.review = false;
        break;
      case '--timeout':
        f.consultTimeoutMin = int();
        break;
      case '--coder-timeout':
        f.coderTimeoutMin = int();
        break;
      case '--retries':
        f.retries = int();
        break;
      default:
        if (a.startsWith('-') && a !== '-') throw new Error(`unknown option ${a}`);
        words.push(a);
    }
  }
  if (words.length) out.request = words.join(' ');
  return out;
}

export const USAGE = `Usage: orchestra [options] "request"
       orchestra [options] -f request.md
       echo "request" | orchestra [options]

Sends the request to GPT (architect) and Cursor (codebase navigator), lets them
compare answers, has a coding agent implement the merged brief, then has GPT and
Cursor review the diff and the coder fix the findings.

Options:
  --cwd <dir>            Repository to work in (default: current directory)
  --card <TASK-N>        Use an Agent Board card's intent/spec/plan as context
  -f, --request-file     Read the request from a file
  --coder <tool>         claude | codex | cursor (default: claude)
  --coder-model <model>  Model for the coding agent
  --gpt <backend>        codex (ChatGPT login, default) | openai (OPENAI_API_KEY) | off
  --no-gpt               Same as --gpt off
  --gpt-model <model>    Model for GPT (required for --gpt openai unless OPENAI_MODEL is set)
  --no-cursor            Do not ask Cursor
  --cursor-model <model> Model for Cursor
  --rounds <n>           Discussion rounds between GPT and Cursor (default: 1)
  --max-fixes <n>        Review → fix iterations (default: 2)
  --no-review            Skip the review after implementing
  --timeout <min>        Per-reply timeout for GPT and Cursor (default: 10)
  --coder-timeout <min>  Per-reply timeout for the coder (default: 40)
  --retries <n>          Retries after a timeout or transient error (default: 1)

Team defaults live in ${CONFIG_FILE}. Secrets come from the environment only:
  OPENAI_API_KEY, OPENAI_MODEL, OPENAI_BASE_URL  (for --gpt openai)
Each run is saved under .agent-board/local/orchestra/<id>/ (transcript.md, brief.md, raw logs).
`;
