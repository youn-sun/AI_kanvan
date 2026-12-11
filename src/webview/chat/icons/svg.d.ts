// esbuild가 .svg를 글자로 넣는다(esbuild.mjs의 chat 번들 loader).
declare module '*.svg' {
  const svg: string;
  export default svg;
}
