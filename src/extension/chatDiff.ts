import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { git, headCommit } from '../runner/git';
import { translate, type Locale } from '../shared/i18n';

const SCHEME = 'agent-board-chat-diff';
const GIT_OBJECT = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;

/** 작업 트리는 그대로 두고 변경 파일의 Git 기준 내용을 읽기 전용 문서로 연다. */
export class ChatDiff implements vscode.Disposable {
  private readonly provider = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    provideTextDocumentContent: (uri) => {
      const file = this.relativeFile(uri.path.slice(1));
      if (!file || !GIT_OBJECT.test(uri.query)) return '';
      return this.baseContent(uri.query, file);
    },
  });

  constructor(private readonly root: string, private readonly locale: Locale) {}

  dispose(): void {
    this.provider.dispose();
  }

  private relativeFile(file: string): string | undefined {
    const rel = path.relative(this.root, path.resolve(this.root, file));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join('/');
  }

  private async baseContent(revision: string, file: string): Promise<string> {
    return git(this.root, ['show', `${revision}:./${file}`]).catch(() => '');
  }

  async open(file: string, checkpoint?: string): Promise<void> {
    const relative = this.relativeFile(file);
    if (!relative) return;
    const root = await fs.realpath(this.root);
    const workspaceFile = path.resolve(root, relative);
    const real = await fs.realpath(workspaceFile).catch(() => undefined);
    if (real && (real !== workspaceFile || !(await fs.stat(real)).isFile())) return;
    let tree: string | undefined;
    if (checkpoint && GIT_OBJECT.test(checkpoint)) {
      const kind = await git(this.root, ['cat-file', '-t', checkpoint]).catch(() => '');
      if (kind.trim() === 'tree') tree = checkpoint;
    }
    const base = tree ?? (await headCommit(this.root));
    if (!base && !real) return;

    const before = vscode.Uri.from({ scheme: SCHEME, path: `/${relative}`, query: base ?? '' });
    const after = real
      ? vscode.Uri.file(path.resolve(this.root, relative))
      : vscode.Uri.from({ scheme: SCHEME, path: `/${relative}`, query: 'deleted' });
    const title = translate(this.locale, tree ? 'chat.checkpointDiffTitle' : 'chat.diffTitle', { file: relative });
    await vscode.commands.executeCommand('vscode.diff', before, after, title);
  }
}
