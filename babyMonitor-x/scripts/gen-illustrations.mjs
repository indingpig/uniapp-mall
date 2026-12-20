#!/usr/bin/env node
/**
 * gen-illustrations.mjs — 将旧工程 10 张静态多色/插画 SVG 批量栅格化为 3x 高清 PNG
 *
 * 为什么需要栅格化：
 *   uni-app x 蒸汽模式 Android/iOS 原生 <image> 不支持直接渲染 .svg 矢量图，
 *   全部静态插画（6 张宝宝状态大脸 + 3 张配网雷达动画帧 + 1 张空态监护波形）须转为高分 PNG。
 *
 * 源文件（只读 ../uniapp/src/static/icons/，包含 disign/ 图标库之外的 3 张 face-*-orange.svg）：
 * - 6 张大表情（首页渲染最大 200rpx ≈ 104px → 3x = 312×312 px）
 * - 1 张空态插画（历史/统计最大 160rpx ≈ 83px → 3x = 256×256 px）
 * - 3 张雷达帧（配网渲染 56rpx ≈ 29px → 4× viewBox = 112×112 px）
 *
 * 用法（在 babyMonitor-x/ 下）：
 *   node scripts/gen-illustrations.mjs
 */
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');
const LEGACY_ROOT = resolve(PROJECT_ROOT, '../uniapp');
const SRC_DIR = join(LEGACY_ROOT, 'src', 'static', 'icons');
const OUT_DIR = join(PROJECT_ROOT, 'static', 'icons');

/** 优先从当前工程解析 sharp，缺失时回退至同仓 ../uniapp/node_modules */
function loadSharp() {
  const localRequire = createRequire(join(PROJECT_ROOT, 'package.json'));
  try {
    return localRequire('sharp');
  }
  catch {
    const legacyRequire = createRequire(join(LEGACY_ROOT, 'package.json'));
    return legacyRequire('sharp');
  }
}

const sharp = loadSharp();

/** @type {{ name: string, size: number }[]} */
const ILLUSTRATIONS = [
  // 6 张宝宝状态大脸（首页 .status-face = 200rpx ≈ 104px，3x = 312px）
  { name: 'face-sleep-orange', size: 312 },
  { name: 'face-awake-orange', size: 312 },
  { name: 'face-cry-orange', size: 312 },
  { name: 'face-active', size: 312 },
  { name: 'face-pulse', size: 312 },
  { name: 'face-sleep-offline', size: 312 },
  // 1 张空态/访客主视觉（最大 .empty__img = 160rpx ≈ 83px，3x ≈ 256px）
  { name: 'ic-monitor-wave', size: 256 },
  // 3 张配网雷达动画帧（.radar-frame = 56rpx ≈ 29px，viewBox 28×28 的 4x = 112px）
  { name: 'ic-radar-f1', size: 112 },
  { name: 'ic-radar', size: 112 },
  { name: 'ic-radar-f3', size: 112 },
];

/**
 * 覆写根 <svg> 的 width/height 为目标像素尺寸，让 librsvg 直接按目标分辨率矢量光栅化，
 * 避免先低分渲染再放大导致的边缘模糊。
 */
function scaleSvgRoot(svgText, size) {
  return svgText.replace(/<svg\b([^>]*)>/i, (_match, attrs) => {
    let updated = attrs
      .replace(/\bwidth="[^"]*"/i, '')
      .replace(/\bheight="[^"]*"/i, '')
      .trim();
    updated = `${updated} width="${size}" height="${size}"`;
    return `<svg ${updated}>`;
  });
}

mkdirSync(OUT_DIR, { recursive: true });

let totalBytes = 0;
for (const item of ILLUSTRATIONS) {
  const srcPath = join(SRC_DIR, `${item.name}.svg`);
  if (!existsSync(srcPath)) {
    console.error(`[gen-illustrations] ✗ 找不到源 SVG：${srcPath}`);
    process.exit(1);
  }
  const svgRaw = readFileSync(srcPath, 'utf8');
  const scaledSvg = scaleSvgRoot(svgRaw, item.size);
  const outPath = join(OUT_DIR, `${item.name}.png`);

  await sharp(Buffer.from(scaledSvg, 'utf8'))
    .resize(item.size, item.size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toFile(outPath);

  const bytes = statSync(outPath).size;
  totalBytes += bytes;
  console.log(`  - ${item.name}.png  ${item.size}x${item.size}  (${bytes} B)`);
}

console.log(`\n[gen-illustrations] ✓ 已生成 ${ILLUSTRATIONS.length} 张 3x PNG 插画（共 ${(totalBytes / 1024).toFixed(1)} KB）→ ${OUT_DIR}`);
