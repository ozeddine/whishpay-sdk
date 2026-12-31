import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'docs', 'spike', 'scripts'] },
  ...tseslint.configs.recommended,
);
