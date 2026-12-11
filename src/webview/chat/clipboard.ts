// 붙여넣기·끌어다 놓기에서 첨부할 파일 고르기.

/** DataTransfer에서 쓰는 부분만 (테스트에서 흉내 내기 쉽게) */
export interface TransferLike {
  items?: ArrayLike<{ kind: string; getAsFile(): File | null }>;
  files: ArrayLike<File>;
}

/**
 * 클립보드·끌어다 놓기의 파일. 스크린샷은 files가 비고 items에만 있을 때가 있다.
 * items와 files에는 같은 파일이 함께 들어오는데, getAsFile()은 부를 때마다 lastModified를 지금 시각으로 찍어서
 * 둘을 합쳐 중복을 거르면 한 장이 두 번 들어간다. 그래서 items에 파일이 있으면 items만, 없을 때만 files를 쓴다.
 */
export function imageFiles(data: TransferLike | null | undefined, includeOtherFiles = false): File[] {
  if (!data) return [];
  const fromItems = Array.from(data.items ?? [])
    .filter((i) => i.kind === 'file')
    .map((i) => i.getAsFile())
    .filter((f): f is File => !!f);
  const source = fromItems.length ? fromItems : Array.from(data.files);
  return source.filter((f) => includeOtherFiles || f.type.startsWith('image/'));
}
