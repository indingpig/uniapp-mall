import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { STATUS_META } from '@/constants/babyStatus';
import { ICON_GLYPHS } from '@/constants/iconGlyphs';
// @ts-expect-error ESM script module without .d.ts
import { checkUcssSource } from '../scripts/check-ucss.mjs';
// @ts-expect-error ESM script module without .d.ts
import { convertRpxText } from '../scripts/convert-rpx.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

test('convertRpxText: 换算 rpx()、字面 rpx 并保护注释与 @function 定义', () => {
  const src = [
    '@function rpx($px) { @return $px * 1rpx; }',
    '/* 注释里的 24rpx 与 rpx(12) 不可改动 */',
    '// 行注释里的 16rpx 与 rpx(8)',
    '.card {',
    '  padding: rpx(14) rpx(-4) -rpx(6) rpx(0);',
    '  width: 750rpx;',
    '  height: 25rpx;',
    '  margin-left: -8rpx;',
    '  background: url("https://example.com/24rpx.png");',
    '  gap: rpx($gap);',
    '}',
  ].join('\n');

  const res = convertRpxText(src);
  assert.equal(res.changed, true);
  assert.equal(res.rpxCallCount, 4);
  assert.equal(res.rpxLiteralCount, 3);
  assert.equal(res.unresolvedCalls.length, 1);
  assert.equal(res.unresolvedCalls[0].expr, 'rpx($gap)');
  assert.match(res.output, /@function rpx\(\$px\)/);
  assert.match(res.output, /\/\* 注释里的 24rpx 与 rpx\(12\) 不可改动 \*\//);
  assert.match(res.output, /\/\/ 行注释里的 16rpx 与 rpx\(8\)/);
  assert.match(res.output, /padding: 14px -4px -6px 0px;/);
  assert.match(res.output, /width: 390px;/);
  assert.match(res.output, /height: 13px;/);
  assert.match(res.output, /margin-left: -4\.16px;/);
  assert.match(res.output, /url\("https:\/\/example\.com\/24rpx\.png"\)/);

  const intRes = convertRpxText('.a { margin: 24rpx; }', { roundInt: true });
  assert.equal(intRes.output, '.a { margin: 12px; }');
});

test('checkUcssSource: 捕获全部 UCSS / Vapor 违规项并放行合法写法', () => {
  const badUvue = `<template>
  <!-- #ifdef APP-PLUS -->
  <view class="sticky-top gap-4" style="padding: 12rpx" :style="ok ? { paddingTop: '8px' } : undefined">
    <text>demo</text>
  </view>
  <!-- #endif -->
</template>
<script setup lang="ts">
const x = plus.android;
const y = UTSAndroid;
</script>
<style lang="scss">
.row {
  display: flex;
  gap: 8px;
  font-family: 'PingFang SC', sans-serif;
  lines: 2;
  .child {
    position: sticky;
    display: block;
  }
  &::after {
    content: '';
  }
  &:not(:first-child) {
    margin-top: rpx(8);
  }
  & + & {
    border-top: 1px solid #eee;
  }
}
</style>`;

  const issues = checkUcssSource(badUvue, 'pages/demo/index.uvue');
  const rules = new Set(issues.map((i: { rule: string }) => i.rule));
  for (const expected of [
    'no-legacy-ifdef',
    'no-sticky',
    'no-gap-class',
    'no-rpx-literal',
    'no-plus-or-utsandroid',
    'flex-missing-direction',
    'no-css-gap',
    'no-multi-font-family',
    'no-css-lines',
    'no-nullable-style',
    'no-descendant-selector',
    'no-unsupported-display',
    'no-pseudo-element',
    'no-structural-pseudo',
    'no-rpx-call',
    'no-sibling-selector',
  ]) {
    assert.ok(rules.has(expected), `应检测到规则 ${expected}，实际命中：${[...rules].join(', ')}`);
  }

  const goodUvue = `<template>
  <!-- #ifdef APP-ANDROID -->
  <view class="row">
    <text class="label">ok</text>
  </view>
  <!-- #endif -->
</template>
<script setup lang="ts">
const ok = true;
</script>
<style lang="scss">
@keyframes pulse {
  0% { opacity: 1; }
  100% { opacity: 0.4; }
}
.row {
  display: flex;
  flex-direction: row;
  padding: 12px;
}
.label {
  font-family: sans-serif;
  font-size: 14px;
}
</style>`;

  assert.deepEqual(checkUcssSource(goodUvue, 'pages/clean/index.uvue'), []);
});

test('图标字体与 10 张静态 PNG 资产完整就位', () => {
  const ttfPath = join(PROJECT_ROOT, 'static', 'fonts', 'baby-monitor.ttf');
  const jsonPath = join(PROJECT_ROOT, 'static', 'fonts', 'baby-monitor.json');
  assert.ok(existsSync(ttfPath), '缺少 /static/fonts/baby-monitor.ttf');
  assert.ok(existsSync(jsonPath), '缺少 /static/fonts/baby-monitor.json');

  const cpMap = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, number>;
  const glyphKeys = Object.keys(ICON_GLYPHS).sort();
  assert.equal(glyphKeys.length, 38);
  assert.deepEqual(glyphKeys, Object.keys(cpMap).sort());

  // 码点唯一且全部在私用区
  const seen = new Set<number>();
  for (const key of glyphKeys) {
    const cp = ICON_GLYPHS[key as keyof typeof ICON_GLYPHS].codePointAt(0)!;
    assert.equal(cp, cpMap[key]);
    assert.ok(cp >= 0xE000 && cp <= 0xF8FF);
    assert.ok(!seen.has(cp), `码点重复：${key}`);
    seen.add(cp);
  }

  // STATUS_META 表情全部指向已落盘的 .png
  for (const [state, meta] of Object.entries(STATUS_META)) {
    assert.ok(meta.face.endsWith('.png'), `STATUS_META.${state}.face 应指向 .png，实际：${meta.face}`);
    const abs = join(PROJECT_ROOT, meta.face.replace(/^\//, ''));
    assert.ok(existsSync(abs), `缺少静态 PNG 资源：${meta.face}`);
  }

  // 补齐校验其余 4 张非 STATUS_META 的静态插画
  for (const name of ['ic-monitor-wave.png', 'ic-radar-f1.png', 'ic-radar.png', 'ic-radar-f3.png']) {
    assert.ok(existsSync(join(PROJECT_ROOT, 'static', 'icons', name)), `缺少静态插画：${name}`);
  }
});
