import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// @ts-expect-error 루트 tsconfig는 웹뷰(.tsx)를 검사하지 않는다(JSX 설정 없음). 변환은 Vitest가 한다.
import { Markdown } from '../../src/webview/chat/Markdown';

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe('chat Markdown', () => {
  it('renders an indented # line as text instead of looping forever', () => {
    const html = render('hello\n  # indented comment\nafter');
    expect(html).toContain('# indented comment');
    expect(html).toContain('after');
  });

  it('still renders real headings, lists and quotes', () => {
    const html = render('# Title\n  - item\n> quote');
    expect(html).toContain('md-h1');
    expect(html).toContain('<li>');
    expect(html).toContain('<blockquote>');
  });
});
