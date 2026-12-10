import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { Locale } from '../shared/i18n';

/** entry: dist/ 아래 번들 이름 (webview: 보드, chat: AI 채팅) */
export function renderWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, locale: Locale, entry = 'webview', title = 'Agent Board'): string {
  const nonce = randomBytes(16).toString('base64');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', `${entry}.js`));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', `${entry}.css`));
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    // TASK-3 CV-1: 카드 canvas는 확장 프로그램이 변환한 코드를 웹뷰에서 실행한다(보드에만 필요하다).
    `script-src 'nonce-${nonce}'${entry === 'webview' ? " 'unsafe-eval'" : ''}`,
    `font-src ${webview.cspSource}`,
    // 채팅 첨부 이미지 미리보기. 읽을 수 있는 폴더는 패널의 localResourceRoots가 채팅 이미지 폴더로 제한한다.
    ...(entry === 'chat' ? [`img-src ${webview.cspSource}`] : []),
  ].join('; ');
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style}">
<title>${title}</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}
