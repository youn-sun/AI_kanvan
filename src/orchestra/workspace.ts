// 오케스트레이션이 시작될 때의 작업 폴더를 기준으로, 그 뒤에 생긴 변경만 골라 낸다.
// 이미 고쳐져 있던 파일은 `git stash create` 스냅샷으로 기준에 포함해 리뷰 대상에서 뺀다.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { git, MAX_DIFF_CHARS } from '../runner/git';

export interface Changes {
  files: string[];
  diff: string;
}

export interface Workspace {
  /** 현재 상태를 기준으로 잡는다. */
  snapshot(): Promise<void>;
  /** 기준 이후 바뀐 파일과 diff */
  changes(): Promise<Changes>;
}

const NEW_FILE_CHARS = 20_000;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export class GitWorkspace implements Workspace {
  private base = 'HEAD';
  private untrackedBefore = new Set<string>();

  /** ignore: 변경으로 치지 않을 경로 접두어(레포 기준). 오케스트레이션 기록 폴더 등 */
  constructor(
    private readonly cwd: string,
    private readonly ignore: string[] = [],
  ) {}

  private keep = (file: string) => !this.ignore.some((p) => file === p || file.startsWith(p.endsWith('/') ? p : `${p}/`));

  private async untracked(): Promise<string[]> {
    return (await git(this.cwd, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean).filter(this.keep);
  }

  async snapshot(): Promise<void> {
    // 작업 트리를 건드리지 않고 현재 내용을 커밋 객체로만 만든다. 변경이 없으면 빈 문자열.
    const stash = (await git(this.cwd, ['stash', 'create']).catch(() => '')).trim();
    // 커밋이 없는 레포는 빈 트리를 기준으로 삼는다.
    this.base = stash || (await git(this.cwd, ['rev-parse', 'HEAD']).catch(() => EMPTY_TREE)).trim();
    this.untrackedBefore = new Set(await this.untracked());
  }

  async changes(): Promise<Changes> {
    const tracked = (await git(this.cwd, ['diff', '--name-only', this.base])).split('\n').filter(Boolean).filter(this.keep);
    const added = (await this.untracked()).filter((f) => !this.untrackedBefore.has(f));
    const pathspec = this.ignore.length ? ['--', '.', ...this.ignore.map((p) => `:(exclude)${p}`)] : [];
    let diff = await git(this.cwd, ['diff', this.base, ...pathspec]);
    for (const file of added) {
      const content = await fs.readFile(path.join(this.cwd, file), 'utf8').catch(() => '(unreadable)');
      const body = content.length > NEW_FILE_CHARS ? `${content.slice(0, NEW_FILE_CHARS)}\n… (truncated)` : content;
      diff += `\n--- /dev/null\n+++ b/${file} (new file)\n${body.split('\n').map((l) => `+${l}`).join('\n')}\n`;
    }
    if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n… (truncated)`;
    return { files: [...new Set([...tracked, ...added])], diff };
  }
}
