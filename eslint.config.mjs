import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', '.vscode-test/**'] },
  ...tseslint.configs.recommended,
  {
    // 확장 호스트가 require로 불러오는 CommonJS 테스트 진입점
    files: ['**/*.cjs'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      // 효과가 (구독 해제 함수가 아닌) 값을 돌려주면 React가 정리 함수로 보고 호출한다. Cursor의 웹뷰 API(setState 등)는 값을 돌려줘서 화면이 깨진다.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.name=/^use(Layout|Insertion)?Effect$/] > ArrowFunctionExpression[expression=true]:not([body.callee.name="onMessage"])',
          message: 'Wrap the effect body in braces: a returned value is treated as a cleanup function.',
        },
      ],
    },
  },
);
