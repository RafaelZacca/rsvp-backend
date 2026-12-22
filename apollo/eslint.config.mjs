// ESLint flat config (ESLint 9). Same rules as the former .eslintrc.json: eslint:recommended,
// @typescript-eslint/recommended and Prettier as an ESLint rule.
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import prettierRecommended from 'eslint-plugin-prettier/recommended';

export default [
  { ignores: ['**/dist/'] },
  {
    files: ['**/*.ts', '**/*.tsx'],
    ...js.configs.recommended,
  },
  ...tsPlugin.configs['flat/recommended'],
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: { ecmaVersion: 2020, sourceType: 'module' },
  },
  prettierRecommended,
];
