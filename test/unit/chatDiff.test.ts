import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ChatDiff } from '../../src/extension/chatDiff';
import { git } from '../../src/runner/git';

const vscode = vi.hoisted(() => ({
  executeCommand: vi.fn(),
  registerProvider: vi.fn(),
}));

vi.mock('vscode', () => ({
  commands: { executeCommand: vscode.executeCommand },
  workspace: { registerTextDocumentContentProvider: vscode.registerProvider },
  Uri: { from: (uri: unknown) => uri, file: (fsPath: string) => ({ fsPath }) },
}));

it('opens a tracked file against its committed content and keeps the worktree unchanged', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kanvan-chat-diff-'));
  await git(root, ['init', '--template=']);
  const relative = 'file with spaces.ts';
  const file = path.join(root, relative);
  await fs.writeFile(file, 'export const value = 1;\n');
  await git(root, ['add', '--', relative]);
  await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'test baseline']);
  await fs.writeFile(file, 'export const value = beforeReply;\n');
  await git(root, ['add', '--', relative]);
  const checkpoint = (await git(root, ['write-tree'])).trim();
  await fs.writeFile(file, 'export const value = 2;\n');
  vscode.registerProvider.mockReturnValue({ dispose() {} });

  const diff = new ChatDiff(root, 'en');
  try {
    await diff.open(file);
    const [command, before, after] = vscode.executeCommand.mock.calls[0]!;
    expect(command).toBe('vscode.diff');
    expect(after).toEqual({ fsPath: file });
    const [, provider] = vscode.registerProvider.mock.calls[0]!;
    expect(await provider.provideTextDocumentContent(before)).toBe('export const value = 1;\n');
    expect(await fs.readFile(file, 'utf8')).toBe('export const value = 2;\n');

    await diff.open('../outside.ts');
    expect(vscode.executeCommand).toHaveBeenCalledTimes(1);

    await diff.open(file, checkpoint);
    const [, replyBefore, , title] = vscode.executeCommand.mock.calls[1]!;
    expect(title).toContain('Before this reply');
    expect(await provider.provideTextDocumentContent(replyBefore)).toBe('export const value = beforeReply;\n');
  } finally {
    diff.dispose();
  }
});
