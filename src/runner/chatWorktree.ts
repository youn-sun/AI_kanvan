// 6단계: 채팅 에이전트별 worktree. 쓰기 모드에서 에이전트마다(채팅방 + 에이전트) 따로 일해 동시에 고쳐도 섞이지 않게 한다.
//
// - 위치: <저장소>-worktrees/chat/<방>/<에이전트>. 브랜치 없이 HEAD에 붙인다(`worktree add --detach`).
//   카드는 task/<ID> 브랜치를 쓰고, 같은 브랜치는 worktree 한 곳에만 체크아웃되기 때문이다.
// - 시작(prepare): 저장소의 지금 작업 트리(커밋 안 한 변경·새 파일 포함, .gitignore 제외)를 스냅숏으로 만들어
//   worktree를 정확히 그 상태로 맞춘다. 에이전트가 옛 코드에서 일하지 않게 한다. 그 스냅숏이 이번 턴의 기준(base)이다.
// - 끝(collect → apply): worktree에서 바뀐 파일만 저장소에 쓴다. 저장소의 같은 파일이 기준 이후 바뀌었으면
//   (사용자가 고쳤거나 다른 에이전트가 먼저 반영함) 덮어쓰지 않고 충돌로 돌려준다. 채팅은 그때 "적용" 버튼을 띄운다.
// - 저장소의 인덱스·브랜치는 건드리지 않는다. 작업 트리 파일만 쓴다.

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { snapshot } from './checkpoint';

const MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd: string, args: string[], encoding: 'utf8' | 'buffer' = 'utf8'): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: MAX_BUFFER }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]}: ${String(stderr).trim() || err.message}`));
      else resolve(encoding === 'utf8' ? String(stdout) : stdout);
    });
  });
}

function gitBlob(cwd: string, spec: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['cat-file', 'blob', spec], { cwd, maxBuffer: MAX_BUFFER, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git cat-file: ${String(stderr).trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

/** worktree로 옮기지 않는 경로(심볼릭 링크로 연결하는 의존성 폴더) */
const LINKED = ['node_modules'];
/** .gitignore라 스냅숏에 없지만 worktree에도 있어야 하는 설정(Hook·CLI 설정). 있으면 복사한다 */
const COPIED_CONFIG = [
  path.join('.claude', 'settings.local.json'),
  path.join('.codex', 'hooks.json'),
  path.join('.cursor', 'hooks.json'),
  path.join('.cursor', 'cli.json'),
];

const CLAUDE_LOCAL = path.join('.claude', 'settings.local.json');

/**
 * from 설정의 permissions.allow 중 to에 없는 규칙을 to에 더한다. 다른 설정은 그대로 둔다.
 * worktree에서 "항상 허용"한 규칙이 다음 턴의 설정 복사로 사라지지 않게 한다.
 */
export async function mergeAllowRules(from: string, to: string): Promise<string[]> {
  const read = async (f: string) => JSON.parse(await fs.readFile(f, 'utf8')) as { permissions?: { allow?: unknown } };
  const src = await read(from).catch(() => undefined);
  const learned = Array.isArray(src?.permissions?.allow) ? src.permissions.allow.filter((r): r is string => typeof r === 'string') : [];
  if (!learned.length) return [];
  const dest = (await exists(to)) ? await read(to) : {};
  const allow = Array.isArray(dest.permissions?.allow) ? (dest.permissions.allow as unknown[]) : [];
  const added = learned.filter((r) => !allow.includes(r));
  if (!added.length) return [];
  const next = { ...dest, permissions: { ...(dest.permissions ?? {}), allow: [...allow, ...added] } };
  await fs.mkdir(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`);
  await fs.rename(tmp, to);
  return added;
}

const safe = (s: string) => s.replace(/[^\w.-]/g, '_').slice(0, 64) || 'room';

/**
 * 작업 폴더가 들어 있는 Git 저장소의 최상위와, 그 안에서 작업 폴더의 위치(prefix, "/"로 끝나거나 빈 문자열).
 * worktree는 저장소 전체이고 바뀐 파일 경로도 최상위 기준이라, 반영은 최상위에 하고 에이전트는 worktree 안의 같은 위치에서 일한다.
 */
export async function repoTop(root: string): Promise<{ top: string; prefix: string }> {
  const top = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
  const prefix = (await git(root, ['rev-parse', '--show-prefix'])).trim();
  return { top: top || root, prefix };
}

/** 채팅방·에이전트의 worktree 위치. 카드 worktree와 같은 `<저장소>-worktrees/` 아래 */
export function chatWorktreePath(root: string, roomId: string, agent: string): string {
  return path.join(path.dirname(root), `${path.basename(root)}-worktrees`, 'chat', safe(roomId), safe(agent));
}

const ignoredPath = (p: string) => LINKED.some((l) => p === l || p.startsWith(`${l}/`));

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(
    () => true,
    () => false,
  );
}

/**
 * worktree를 만들고(없으면) 저장소의 지금 작업 트리와 똑같이 맞춘다. 이번 턴의 기준 tree를 돌려준다.
 * 저장소가 git이 아니거나 스냅숏을 못 만들면 실패한다(채팅은 worktree 없이 진행한다).
 */
export async function prepareWorktree(root: string, wt: string): Promise<string> {
  const base = await snapshot(root);
  if (!base) throw new Error('cannot snapshot the repository working tree');
  if (!(await exists(path.join(wt, '.git')))) {
    await fs.mkdir(path.dirname(wt), { recursive: true });
    // 남은 폴더가 있으면(지난번 실패) 정리하고 다시 만든다.
    await fs.rm(wt, { recursive: true, force: true });
    await git(root, ['worktree', 'prune']).catch(() => undefined);
    await git(root, ['worktree', 'add', '--detach', wt, 'HEAD']);
  }
  // worktree의 인덱스·작업 트리를 기준 tree로 맞추고, 기준에 없는 파일은 지운다(의존성 링크는 둔다).
  await git(wt, ['read-tree', '--reset', '-u', base]);
  await git(wt, ['clean', '-fdq', ...LINKED.flatMap((l) => ['-e', l])]);
  for (const l of LINKED) {
    const from = path.join(root, l);
    const to = path.join(wt, l);
    if ((await exists(from)) && !(await exists(to))) await fs.symlink(from, to, 'dir').catch(() => undefined);
  }
  // 지난 턴에 "항상 허용"으로 worktree 설정에 생긴 규칙을 저장소 설정으로 옮긴다(아래 복사가 덮어쓰기 전에).
  await mergeAllowRules(path.join(wt, CLAUDE_LOCAL), path.join(root, CLAUDE_LOCAL)).catch(() => undefined);
  for (const c of COPIED_CONFIG) {
    const from = path.join(root, c);
    if (!(await exists(from))) continue;
    await fs.mkdir(path.dirname(path.join(wt, c)), { recursive: true });
    await fs.copyFile(from, path.join(wt, c));
  }
  return base;
}

export interface WorktreeChanges {
  /** 이번 턴이 끝난 worktree의 tree */
  tree: string;
  /** 기준 이후 바뀐 파일(저장소 기준 경로, / 구분) */
  files: string[];
}

/** worktree에서 기준 이후 바뀐 파일. 복사해 넣은 설정과 의존성 링크는 빼고 본다 */
export async function collectChanges(wt: string, base: string): Promise<WorktreeChanges> {
  const tree = await snapshot(wt);
  if (!tree) throw new Error('cannot snapshot the worktree');
  const names = (await git(wt, ['diff', '--name-only', '--no-renames', base, tree])).split('\n').filter(Boolean);
  const copied = new Set(COPIED_CONFIG.map((c) => c.split(path.sep).join('/')));
  return { tree, files: names.filter((f) => !ignoredPath(f) && !copied.has(f)) };
}

export interface ApplyResult {
  /** 저장소에 쓴 파일 */
  applied: string[];
  /** 기준 이후 저장소에서도 바뀌어 쓰지 않은 파일(force면 비어 있다) */
  conflicts: string[];
  /** 저장소 밖으로 나가는 경로라 반영하지 않은 파일 */
  rejected?: string[];
}

/**
 * worktree의 변경(files)을 저장소 작업 트리에 쓴다. 저장소의 같은 파일이 기준 이후 바뀌었으면 하나도 쓰지 않고
 * 충돌 목록을 돌려준다(일부만 반영되지 않게). force면 충돌을 무시하고 worktree 내용으로 덮어쓴다.
 */
export function applyChanges(root: string, base: string, changes: WorktreeChanges, force = false): Promise<ApplyResult> {
  // 같은 저장소에 대한 반영은 하나씩 한다. 충돌 검사와 쓰기를 한 잠금 안에서 해야, 동시에 끝난 두 에이전트가
  // 둘 다 "충돌 없음"으로 보고 같은 파일을 덮어쓰는 일이 없다.
  return withRootLock(root, () => applyUnlocked(root, base, changes, force));
}

/** 저장소(작업 폴더)별 반영 잠금. 이 확장 프로그램 안의 모든 채팅 창이 함께 쓴다 */
const rootLocks = new Map<string, Promise<unknown>>();

export function withRootLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const run = (rootLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  rootLocks.set(key, run);
  void run.finally(() => {
    if (rootLocks.get(key) === run) rootLocks.delete(key);
  }).catch(() => undefined);
  return run;
}

/**
 * 반영해도 되는 경로인지: 상대 경로이고, `..`·`.git`으로 저장소 밖이나 git 내부로 나가지 않으며,
 * 이미 있는 상위 폴더가 링크로 저장소 밖을 가리키지 않아야 한다.
 */
async function insideRepo(root: string, file: string): Promise<boolean> {
  if (!file || file.includes('\0') || path.isAbsolute(file) || /^[a-zA-Z]:/.test(file)) return false;
  const parts = file.split(/[\\/]/);
  // `.git`은 대소문자와 관계없이(대소문자를 구분하지 않는 파일 시스템) 경로 어디에 있든 거부한다(하위 저장소 포함).
  if (parts.some((p) => p === '..' || p === '' || p.toLowerCase() === '.git')) return false;
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, ...parts);
  if (!target.startsWith(realRoot + path.sep)) return false;
  // 가장 가까운 기존 상위 폴더의 실제 경로도 저장소 안이어야 한다(링크된 폴더를 거쳐 밖에 쓰지 않게).
  let dir = path.dirname(target);
  while (dir.startsWith(realRoot) && !(await exists(dir))) dir = path.dirname(dir);
  const real = await fs.realpath(dir).catch(() => dir);
  return real === realRoot || real.startsWith(realRoot + path.sep);
}

async function applyUnlocked(root: string, base: string, changes: WorktreeChanges, force: boolean): Promise<ApplyResult> {
  // 저장소 밖으로 나가는 경로는 반영하지 않고 따로 알린다(트리·저장된 상태가 조작돼도 밖에 쓰지 않게).
  const rejected: string[] = [];
  const files: string[] = [];
  for (const f of changes.files) ((await insideRepo(root, f)) ? files : rejected).push(f);
  if (!files.length) return { applied: [], conflicts: [], ...(rejected.length ? { rejected } : {}) };
  const current = await snapshot(root);
  if (!current) throw new Error('cannot snapshot the repository working tree');
  const conflicts = (await git(root, ['diff', '--name-only', '--no-renames', base, current, '--', ...files])).split('\n').filter(Boolean);
  if (conflicts.length && !force) return { applied: [], conflicts, ...(rejected.length ? { rejected } : {}) };
  // tree 안의 각 파일의 모드(일반·실행·링크). 없으면 삭제된 파일이다.
  const entries = new Map<string, string>();
  const listed = await git(root, ['ls-tree', '-r', '-z', changes.tree, '--', ...files]);
  for (const rec of listed.split('\0').filter(Boolean)) {
    const [meta, file] = rec.split('\t');
    entries.set(file!, meta!.split(' ')[0]!);
  }
  const applied: string[] = [];
  for (const file of files) {
    // 쓰기 직전에 다시 확인한다. 같은 반영 안에서 앞서 만든 링크(저장소 밖을 가리킴)를 따라 쓰거나 지우지 않게 한다.
    if (!(await insideRepo(root, file))) {
      rejected.push(file);
      continue;
    }
    const target = path.join(root, ...file.split('/'));
    const mode = entries.get(file);
    if (!mode) {
      // 링크 자체는 지우되 링크가 가리키는 곳은 따라가지 않는다(fs.rm은 링크를 따라가지 않는다).
      await fs.rm(target, { force: true });
      applied.push(file);
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    // 폴더를 만드는 사이 경로가 바뀌지 않았는지 쓰기 직전에 한 번 더 본다.
    if (!(await insideRepo(root, file))) {
      rejected.push(file);
      continue;
    }
    const blob = await gitBlob(root, `${changes.tree}:${file}`);
    // 대상이 링크면 먼저 지운다(writeFile이 링크를 따라 밖에 쓰지 않게).
    await fs.rm(target, { force: true });
    if (mode === '120000') await fs.symlink(blob.toString('utf8'), target);
    else await fs.writeFile(target, blob, { mode: mode === '100755' ? 0o755 : 0o644 });
    applied.push(file);
  }
  return { applied, conflicts: force ? [] : conflicts, ...(rejected.length ? { rejected } : {}) };
}

/** 채팅방의 worktree를 지운다(방을 비우거나 기능을 끌 때). 없으면 아무것도 하지 않는다 */
export async function removeWorktree(root: string, wt: string): Promise<void> {
  if (!(await exists(wt))) return;
  await git(root, ['worktree', 'remove', '--force', wt]).catch(async () => {
    await fs.rm(wt, { recursive: true, force: true });
    await git(root, ['worktree', 'prune']).catch(() => undefined);
  });
}
