import { describe, expect, it } from 'vitest';
import { imageFiles } from '../../src/webview/chat/clipboard';

const file = (name: string, type: string, lastModified: number) => new File([new Uint8Array(10)], name, { type, lastModified });

describe('imageFiles', () => {
  it('uses one copy when the same screenshot is in both items and files', () => {
    // 실제 클립보드처럼: items의 getAsFile()은 부를 때마다 lastModified가 지금 시각이라 files의 것과 다르다.
    const inFiles = file('image.png', 'image/png', 1000);
    const data = { items: [{ kind: 'file', getAsFile: () => file('image.png', 'image/png', Date.now()) }], files: [inFiles] };
    expect(imageFiles(data)).toHaveLength(1);
  });

  it('falls back to files when items have none, and skips non-images unless asked', () => {
    const data = { items: [{ kind: 'string', getAsFile: () => null }], files: [file('a.png', 'image/png', 1), file('b.txt', 'text/plain', 1)] };
    expect(imageFiles(data).map((f) => f.name)).toEqual(['a.png']);
    expect(imageFiles(data, true).map((f) => f.name)).toEqual(['a.png', 'b.txt']);
    expect(imageFiles(null)).toEqual([]);
  });
});
