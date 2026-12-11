// 보드가 세션에 전달할 알림(outbox). 확장이 쓰고 Hook(hook.ts, native/hook)이 다음 맥락 이벤트 때 가져간다 (E-12).
//
// 메시지 하나가 파일 하나다: <tool>-<세션>@<밀리초>-<단조 ns>-<id 또는 무작위>.json = {"messages": [..], "ids"?: [..]}
// - 쓰는 쪽은 새 파일만 만든다. 읽고 고쳐 쓰지 않으므로, Hook이 가져가는 순간과 겹쳐도 이미 간 메시지가 다시 들어가지 않는다.
// - Hook은 파일마다 이름을 바꿔(rename) 가져간다. 두 Hook이 동시에 와도 한쪽만 가져간다.
// - 메시지함(8단계) 메시지는 id를 함께 적고, Hook은 가져간 id를 taken/<id>로 남긴다.
//   그래서 메시지함을 다시 맡은 창은 그 id가 아직 outbox에 있거나 이미 가져가졌으면 다시 쓰지 않는다.
// 예전 형식(세션마다 파일 하나, <tool>-<세션>.json)도 읽고 지운다.
// Hook에서도 불러오므로 vscode와 node 밖의 모듈을 쓰지 않는다.

import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

const safe = (sessionId: string) => sessionId.replace(/[^\w.-]/g, '_');

/** 예전 형식의 세션별 알림 파일 */
export function outboxFile(outboxDir: string, tool: string, sessionId: string): string {
  return path.join(outboxDir, `${tool}-${safe(sessionId)}.json`);
}

/** 이 세션의 메시지 파일 이름 앞부분. 세션 이름에 @가 들어가지 않으므로 다른 세션과 섞이지 않는다 */
function prefix(tool: string, sessionId: string): string {
  return `${tool}-${safe(sessionId)}@`;
}

export const TAKEN_DIR = 'taken';

/** 메시지 id는 파일 이름에 들어가므로 안전한 글자만 쓴다 */
function checkId(id: string): void {
  if (!/^[\w-]+$/.test(id)) throw new Error(`bad outbox id: ${id}`);
}

/**
 * 알림 한 통을 쓴다. id를 주면, 그 id가 아직 outbox에 있거나 Hook이 이미 가져갔으면 쓰지 않고 false를 돌려준다.
 */
export async function writeOutbox(outboxDir: string, tool: string, sessionId: string, message: string, id?: string): Promise<boolean> {
  if (id) {
    checkId(id);
    if (await exists(path.join(outboxDir, TAKEN_DIR, id))) return false;
    const names = await fs.readdir(outboxDir).catch(() => [] as string[]);
    if (names.some((n) => n.startsWith(prefix(tool, sessionId)) && n.endsWith(`-${id}.json`))) return false;
  }
  await fs.mkdir(outboxDir, { recursive: true });
  const name = `${prefix(tool, sessionId)}${Date.now().toString().padStart(15, '0')}-${process.hrtime.bigint()}-${id ?? randomBytes(4).toString('hex')}.json`;
  const tmp = path.join(outboxDir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  await fs.writeFile(tmp, JSON.stringify({ messages: [message], ...(id ? { ids: [id] } : {}) }), 'utf8');
  await fs.rename(tmp, path.join(outboxDir, name));
  return true;
}

/** 이 세션의 알림 파일 이름(예전 형식이 먼저, 그다음 쓴 순서) */
function sessionFiles(names: string[], tool: string, sessionId: string): string[] {
  const legacy = path.basename(outboxFile('', tool, sessionId));
  const p = prefix(tool, sessionId);
  return [...names.filter((n) => n === legacy), ...names.filter((n) => n.startsWith(p) && n.endsWith('.json')).sort()];
}

/**
 * Hook: 이 세션의 알림을 모두 가져간다(파일마다 이름을 바꿔 차지한 뒤 지운다). 가져간 메시지함 id는 taken/에 남긴다.
 */
export function takeOutboxSync(outboxDir: string, tool: string, sessionId: string): string[] {
  let names: string[];
  try {
    names = readdirSync(outboxDir);
  } catch {
    return [];
  }
  const messages: string[] = [];
  for (const name of sessionFiles(names, tool, sessionId)) {
    const claimed = path.join(outboxDir, `.${name}.${process.pid}.taking`);
    try {
      renameSync(path.join(outboxDir, name), claimed);
    } catch {
      continue; // 다른 Hook이 먼저 가져갔다.
    }
    try {
      const body = JSON.parse(readFileSync(claimed, 'utf8')) as { messages?: unknown; ids?: unknown };
      if (Array.isArray(body.messages)) messages.push(...body.messages.filter((m): m is string => typeof m === 'string'));
      const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string' && /^[\w-]+$/.test(x)) : [];
      if (ids.length) {
        mkdirSync(path.join(outboxDir, TAKEN_DIR), { recursive: true });
        for (const id of ids) closeSync(openSync(path.join(outboxDir, TAKEN_DIR, id), 'w'));
      }
    } catch {
      // 읽지 못한 파일은 버린다. taken 기록을 못 남겨도 메시지는 전달한다.
    }
    rmSync(claimed, { force: true });
  }
  return messages;
}

/** 이 세션에 아직 가져가지 않은 알림(가져가지 않고 읽기만 한다) */
export async function readOutbox(outboxDir: string, tool: string, sessionId: string): Promise<string[]> {
  const names = await fs.readdir(outboxDir).catch(() => [] as string[]);
  const messages: string[] = [];
  for (const name of sessionFiles(names, tool, sessionId)) {
    try {
      const body = JSON.parse(await fs.readFile(path.join(outboxDir, name), 'utf8')) as { messages?: unknown };
      if (Array.isArray(body.messages)) messages.push(...body.messages.filter((m): m is string => typeof m === 'string'));
    } catch {
      // 그사이 가져갔거나 읽지 못한 파일
    }
  }
  return messages;
}

/** 이 세션에 아직 가져가지 않은 알림을 지운다(되돌리기). 지운 메시지 수를 돌려준다 */
export async function dropOutbox(outboxDir: string, tool: string, sessionId: string): Promise<number> {
  const names = await fs.readdir(outboxDir).catch(() => [] as string[]);
  let count = 0;
  for (const name of sessionFiles(names, tool, sessionId)) {
    const file = path.join(outboxDir, name);
    const text = await fs.readFile(file, 'utf8').catch(() => undefined);
    await fs.rm(file, { force: true });
    try {
      count += (JSON.parse(text ?? '{}') as { messages?: unknown[] }).messages?.length ?? 0;
    } catch {
      // 셀 수 없는 파일
    }
  }
  return count;
}

/** 더는 필요 없는 taken/ 기록을 지운다. keep이 true인 id(아직 다시 맡을 수 있는 메시지)는 남긴다 */
export async function forgetTaken(outboxDir: string, keep: (id: string) => Promise<boolean>): Promise<void> {
  const dir = path.join(outboxDir, TAKEN_DIR);
  for (const id of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!(await keep(id).catch(() => true))) await fs.rm(path.join(dir, id), { force: true });
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
