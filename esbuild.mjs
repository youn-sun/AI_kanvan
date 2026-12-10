import { rmSync } from 'node:fs';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

// 운영 빌드에 이전 sourcemap이 섞이지 않게 비운다.
if (production) rmSync('dist', { recursive: true, force: true });

const common = {
  bundle: true,
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
};

const contexts = await Promise.all([
  esbuild.context({
    ...common,
    entryPoints: ['src/extension/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
  }),
  esbuild.context({
    ...common,
    entryPoints: ['src/hook/hook.ts'],
    outfile: 'dist/hook.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
  }),
  // GPT·Cursor 자문 → 코딩 오케스트레이션 CLI
  esbuild.context({
    ...common,
    entryPoints: ['src/orchestra/cli.ts'],
    outfile: 'dist/orchestra.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
  }),
  esbuild.context({
    ...common,
    entryPoints: ['src/webview/main.tsx'],
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
  }),
  // Claude Code·Codex·Cursor 공용 채팅 화면
  esbuild.context({
    ...common,
    entryPoints: ['src/webview/chat/main.tsx'],
    outfile: 'dist/chat.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    // AI 대표 아이콘(SVG)은 글자로 넣어 화면에 직접 그린다(웹뷰 CSP가 외부 이미지를 막는다).
    loader: { '.svg': 'text' },
    define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
  }),
]);

if (watch) {
  // 모든 번들을 모두 빌드한 뒤 한 줄로 알린다. F5 실행 전 작업(.vscode/tasks.json)이 이 줄을 기다린다.
  await Promise.all(contexts.map((ctx) => ctx.rebuild().catch(() => undefined)));
  console.log('[watch] initial build finished');
  await Promise.all(contexts.map((ctx) => ctx.watch()));
} else {
  await Promise.all(contexts.map((ctx) => ctx.rebuild()));
  await Promise.all(contexts.map((ctx) => ctx.dispose()));
}
