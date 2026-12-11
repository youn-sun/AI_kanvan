// 채팅 체크포인트: 에이전트가 고치기 전 작업 트리를 git tree 객체로 남기고, 나중에 그 상태로 되돌린다.
// 사용자의 인덱스·stash·브랜치는 건드리지 않는다. 임시 인덱스로 스냅숏을 만들고, 복원은 작업 트리에만 쓴다.

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_BUFFER = 64 * 1024 * 1024;

function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: MAX_BUFFER, env: env ? { ...process.env, ...env } : undefined }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]}: ${stderr.trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

/**
 * 지금 작업 트리(추적하지 않는 새 파일 포함, .gitignore 제외)를 tree 객체로 저장하고 그 해시를 돌려준다.
 * git 저장소가 아니면 undefined.
 */
export async function snapshot(cwd: string): Promise<string | undefined> {
  const index = path.join(os.tmpdir(), `agent-board-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    // 사용자의 인덱스를 복사해서 시작하면 stat 정보가 살아 있어 add가 바뀐 파일만 다시 해시한다(큰 저장소에서도 빠르다).
    // 원본 인덱스는 읽기만 한다. 없으면(빈 저장소) 빈 인덱스로 시작한다.
    const real = path.resolve(cwd, (await run(cwd, ['rev-parse', '--git-path', 'index'])).trim());
    await fs.copyFile(real, index).catch(() => undefined);
    await run(cwd, ['add', '-A', '--', '.'], env);
    return (await run(cwd, ['write-tree'], env)).trim() || undefined;
  } catch {
    return undefined;
  } finally {
    await fs.rm(index, { force: true });
  }
}

export interface RestorePlan {
  /** 체크포인트 내용으로 되돌릴 파일 */
  restore: string[];
  /** 체크포인트 뒤에 생겨 지울 파일 */
  remove: string[];
}

/** 체크포인트 이후 바뀐 파일. Git의 NUL 구분 출력은 한글·탭이 있는 이름도 그대로 보존한다. */
export function planRestore(nameStatus: string): RestorePlan {
  const plan: RestorePlan = { restore: [], remove: [] };
  const fields = nameStatus.split('\0');
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index]!;
    const file = fields[index + 1]!;
    if (status === 'A') plan.remove.push(file);
    else plan.restore.push(file);
  }
  return plan;
}

/** 체크포인트 이후 바뀐 파일 목록(되돌리기 전에 사용자에게 보여 준다). */
export async function changesSince(cwd: string, tree: string, current?: string): Promise<RestorePlan> {
  const now = current ?? (await snapshot(cwd));
  if (!now || now === tree) return { restore: [], remove: [] };
  return planRestore(await run(cwd, ['diff', '--relative', '--name-status', '-z', '--no-renames', tree, now]));
}

async function restoreFiles(cwd: string, tree: string, files: string[]): Promise<void> {
  if (files.length) await run(cwd, ['--literal-pathspecs', 'restore', `--source=${tree}`, '--worktree', '--', ...files]);
}

async function hasUnplannedFiles(dir: string, removal: ReadonlySet<string>): Promise<boolean> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() ? await hasUnplannedFiles(file, removal) : !removal.has(file)) return true;
  }
  return false;
}

async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function ensureApprovedTargets(root: string, files: string[], removal: ReadonlySet<string>): Promise<void> {
  for (const file of files) {
    const parts = file.split('/');
    let current = root;
    for (const [index, part] of parts.entries()) {
      if (!part || part === '.' || part === '..' || path.isAbsolute(part)) throw new Error('Invalid path in the rewind plan.');
      current = path.join(current, part);
      const stat = await statIfPresent(current);
      if (!stat) break;
      if (index < parts.length - 1 && !stat.isDirectory()) {
        if (!removal.has(current)) throw new Error(`The rewind would replace an unlisted file above ${file}.`);
        break;
      }
      if (index === parts.length - 1 && stat.isDirectory() && (await hasUnplannedFiles(current, removal))) {
        throw new Error(`The rewind would remove unlisted files from ${file}.`);
      }
    }
  }
}

/** 되돌릴 계획에서 고른 파일만 남긴다(only가 없으면 전부) */
export function limitPlan(plan: RestorePlan, only?: readonly string[]): RestorePlan {
  if (!only) return plan;
  const keep = new Set(only);
  return { restore: plan.restore.filter((f) => keep.has(f)), remove: plan.remove.filter((f) => keep.has(f)) };
}

/**
 * 작업 트리를 체크포인트 상태로 되돌린다. 인덱스는 건드리지 않는다. 되돌린 파일을 돌려준다.
 * only를 주면 그 파일만 되돌린다(예: 에이전트가 고친 파일만. 사용자가 직접 고친 파일은 남긴다).
 */
export async function restore(cwd: string, tree: string, confirmedTree?: string, only?: readonly string[]): Promise<RestorePlan | undefined> {
  const current = await snapshot(cwd);
  if (!current || (confirmedTree && current !== confirmedTree)) return undefined;
  const plan = limitPlan(await changesSince(cwd, tree, current), only);
  const root = await fs.realpath(cwd);
  const removal = new Set(plan.remove.map((file) => path.resolve(root, file)));
  // 파일과 디렉터리가 서로 바뀌면 Git이 인덱스에 없는 파일까지 지울 수 있다.
  await ensureApprovedTargets(root, plan.restore, removal);
  const removed: string[] = [];
  try {
    for (const rel of plan.remove) {
      const abs = path.resolve(root, rel);
      const parent = path.dirname(abs);
      if (!abs.startsWith(root + path.sep) || (await fs.realpath(parent)) !== parent) {
        throw new Error('A path in the rewind plan changed.');
      }
      await fs.rm(abs, { force: true });
      removed.push(rel);
    }
    await ensureApprovedTargets(root, plan.restore, new Set());
    await restoreFiles(cwd, tree, plan.restore);
  } catch (error) {
    // 복원 도중 충돌해도 이미 지운 파일은 확인 직전 스냅숏에서 되살린다.
    try {
      await ensureApprovedTargets(root, removed, new Set());
      await restoreFiles(cwd, current, removed);
    } catch {
      throw new Error(`Rewind and recovery failed. Recovery snapshot: ${current}`, { cause: error });
    }
    throw error;
  }
  return plan;
}
