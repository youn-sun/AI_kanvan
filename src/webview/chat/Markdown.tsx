// 에이전트 답변용 작은 Markdown 렌더러. HTML을 해석하지 않고 React 요소만 만든다.
// 지원: 코드 블록, 제목, 목록, 인용, 표 대신 원문, 인라인 코드·굵게·기울임·링크 텍스트.

import { Fragment, type ReactNode } from 'react';

function inline(text: string, key: string, onFile?: (path: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\))/g;
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const k = `${key}-${i++}`;
    if (t.startsWith('`')) {
      const code = t.slice(1, -1);
      // 파일 경로처럼 보이면 눌러서 연다.
      const isPath = onFile && /^[\w./-]+\.[a-z0-9]{1,6}(:\d+)?$/i.test(code) && code.includes('/');
      out.push(
        isPath ? (
          <code
            key={k}
            className="md-path"
            role="link"
            tabIndex={0}
            onClick={() => onFile!(code.replace(/:\d+$/, ''))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onFile!(code.replace(/:\d+$/, ''));
            }}
          >
            {code}
          </code>
        ) : (
          <code key={k}>{code}</code>
        ),
      );
    } else if (t.startsWith('**')) out.push(<strong key={k}>{t.slice(2, -2)}</strong>);
    else if (t.startsWith('[')) out.push(<span key={k} className="md-link">{t.slice(1, t.indexOf(']'))}</span>);
    else out.push(<em key={k}>{t.slice(1, -1)}</em>);
    last = m.index! + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text, onFile }: { text: string; onFile?: (path: string) => void }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let n = 0;
  const key = () => `b${n++}`;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) body.push(lines[i++]!);
      i++;
      blocks.push(
        <pre key={key()} className="md-code" data-lang={fence[1] || undefined}>
          <code>{body.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const k = key();
      blocks.push(
        <div key={k} className={`md-h md-h${heading[1]!.length}`}>
          {inline(heading[2]!, k, onFile)}
        </div>,
      );
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]!)) items.push(lines[i++]!.replace(/^\s*([-*+]|\d+[.)])\s+/, ''));
      const k = key();
      const children = items.map((it, j) => <li key={j}>{inline(it.replace(/^\[( |x)\]\s*/i, (_m, c: string) => (c === ' ' ? '☐ ' : '☑ ')), `${k}-${j}`, onFile)}</li>);
      blocks.push(ordered ? <ol key={k}>{children}</ol> : <ul key={k}>{children}</ul>);
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) quote.push(lines[i++]!.replace(/^\s*>\s?/, ''));
      const k = key();
      blocks.push(<blockquote key={k}>{inline(quote.join(' '), k, onFile)}</blockquote>);
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    // 제목은 줄 맨 앞의 #만 받으므로 문단 끝 판정도 같게 한다(들여쓴 "  # x"를 둘 다 안 받으면 같은 줄에서 끝없이 돈다).
    while (i < lines.length && lines[i]!.trim() && !/^(\s*```|#{1,6}\s|\s*>|\s*[-*+]\s|\s*\d+[.)]\s)/.test(lines[i]!)) para.push(lines[i++]!);
    // 어떤 경우에도 최소 한 줄은 읽고 넘어간다.
    if (!para.length) para.push(lines[i++]!);
    const k = key();
    blocks.push(
      <p key={k}>
        {para.map((p, j) => (
          <Fragment key={j}>
            {j > 0 && <br />}
            {inline(p, `${k}-${j}`, onFile)}
          </Fragment>
        ))}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}
