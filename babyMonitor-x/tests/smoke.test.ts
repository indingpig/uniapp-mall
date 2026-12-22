import assert from 'node:assert/strict';
import { test } from 'node:test';

// 空仓期工具链冒烟：保证 pnpm test 在业务单测迁入前可正常跑通
test('toolchain smoke', () => {
  assert.equal(1 + 1, 2);
});
