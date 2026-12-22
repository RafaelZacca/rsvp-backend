// ESLint flat config (ESLint 9). Same rules as the former .eslintrc.json: eslint:recommended,
// @typescript-eslint/recommended and Prettier as an ESLint rule.
const js = require('@eslint/js');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const prettierRecommended = require('eslint-plugin-prettier/recommended');

module.exports = [
  { ignores: ['node_modules/', 'dist/'] },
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
