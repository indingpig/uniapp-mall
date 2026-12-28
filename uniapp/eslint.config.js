import uniHelper from '@uni-helper/eslint-config';

export default uniHelper({
  ignores: ['.hbuilderx/**'],
  stylistic: {
    'semi': true,
    'no-console': ['warn', { allow: ['warn', 'error', 'log'] }],
  },
});
