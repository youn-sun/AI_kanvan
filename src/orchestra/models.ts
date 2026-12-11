// 채팅에서 고를 수 있는 에이전트별 모델 목록.
// Claude Code는 별칭(fable·opus·sonnet·haiku)과 전체 이름을 받고, Codex는 로그인할 때 받아 둔 목록을, Cursor는 `--list-models`를 쓴다.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isEffort, type ChatAgentId, type ChatModelOption } from '../shared/chat';

/** 별칭은 그 계열의 최신 모델을 가리킨다. */
export const CLAUDE_MODELS: ChatModelOption[] = [
  { id: 'fable', label: 'Fable (latest)', family: 'Fable' },
  { id: 'opus', label: 'Opus (latest)', family: 'Opus' },
  { id: 'sonnet', label: 'Sonnet (latest)', family: 'Sonnet' },
  { id: 'haiku', label: 'Haiku (latest)', family: 'Haiku' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', family: 'Fable', version: '5.2' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', family: 'Opus', version: '5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', family: 'Sonnet', version: '5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', family: 'Haiku', version: '5.5' },
];

/** gpt-6-luna → Luna 6. 형식이 다르면 계열 없이 둔다 */
function codexFamily(slug: string): Pick<ChatModelOption, 'family' | 'version'> {
  const m = /^gpt-(\d+(?:\.\d+)?)-([a-z]+)$/.exec(slug);
  return m ? { family: m[2]![0]!.toUpperCase() + m[2]!.slice(1), version: m[1] } : {};
}

/** Codex의 models_cache.json에서 목록에 보이는 모델만 읽는다. */
export function parseCodexModels(raw: string): ChatModelOption[] {
  try {
    const data = JSON.parse(raw) as {
      models?: { slug?: string; display_name?: string; visibility?: string; supported_reasoning_levels?: (string | { effort?: string })[] }[];
    };
    return (data.models ?? [])
      .filter((m) => m.slug && m.visibility !== 'hide')
      .map((m) => {
        const efforts = (m.supported_reasoning_levels ?? []).map((l) => (typeof l === 'string' ? l : l?.effort)).filter(isEffort);
        return { id: m.slug!, label: m.display_name || m.slug!, ...codexFamily(m.slug!), ...(efforts.length ? { efforts } : {}) };
      });
  } catch {
    return [];
  }
}

/** `cursor-agent --list-models` 출력("slug - 이름" 줄)을 읽는다. auto는 기본값과 같아서 뺀다. */
export function parseCursorModels(out: string): ChatModelOption[] {
  const list: ChatModelOption[] = [];
  for (const line of out.replace(/[​-‍﻿]/g, '').split('\n')) {
    const m = /^([\w.[\]=,:-]+) - (.+?)\s*(\(current\)|\(default\))?\s*$/.exec(line.trim());
    if (m && m[1] !== 'auto') list.push({ id: m[1]!, label: m[2]!.trim() });
  }
  return list;
}

function run(binary: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    const child = execFile(binary, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => resolve(String(stdout ?? '')));
    child.stdin?.end();
  });
}

/** 에이전트가 쓸 수 있는 모델. 목록을 못 얻으면 빈 배열이다(직접 입력은 여전히 된다). */
export async function listModels(id: ChatAgentId, binary: string | undefined): Promise<ChatModelOption[]> {
  switch (id) {
    case 'claude':
      return CLAUDE_MODELS;
    case 'codex': {
      const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      return parseCodexModels(await fs.readFile(path.join(home, 'models_cache.json'), 'utf8').catch(() => ''));
    }
    case 'cursor':
      return binary ? parseCursorModels(await run(binary, ['--list-models'], 30_000)) : [];
  }
}
