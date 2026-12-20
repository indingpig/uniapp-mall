#!/usr/bin/env node
/**
 * 批量 rpx / rpx($px) → px 换算脚本（设计稿 390px 逻辑宽：750rpx = 390px）
 *
 * 用法（在 babyMonitor-x/ 下）：
 *   node scripts/convert-rpx.mjs <文件或目录...>              # 默认 dry-run 预览，不落盘
 *   node scripts/convert-rpx.mjs --write <文件或目录...>      # 原地写回转换结果
 *   node scripts/convert-rpx.mjs --round-int --write <...>   # 将字面 rpx 换算结果四舍五入为整数 px
 *
 * 换算规则：
 * - rpx(14) / rpx(-4) / rpx(14.5) → 14px / -4px / 14.5px（rpx($px) 本身即以 390px 为基准，还原即为原 px）
 * - 字面 <num>rpx（如 24rpx、-8rpx）→ round(num * 390 / 750, 2) + 'px'（0rpx → 0px）
 * - 含 SCSS 变量/表达式的动态 rpx($gap) 不会盲改，输出行号告警供人工收口
 * - 自动跳过 HTML/CSS/JS 注释、url(...) 与 @function rpx(...) 定义
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const TARGET_EXTS = new Set(['.uvue', '.vue', '.scss', '.css', '.ts']);
const SKIP_DIRS = new Set(['node_modules', 'unpackage', 'uni_modules', 'static', 'dist']);

/**
 * 格式化 px 数值（0 输出 0px 以保证在 calc(...) 中仍合法）
 * @param {number} val
 * @param {boolean} roundInt
 * @returns {string}
 */
export function formatPx(val, roundInt = false) {
  const num = roundInt ? Math.round(val) : Number(val.toFixed(2));
  if (Object.is(num, -0) || num === 0)
    return '0px';
  return `${num}px`;
}

/**
 * 将单个代码段（非注释、非 url）中的 rpx() 与字面 rpx 转为 px
 * @param {string} segment
 * @param {{ roundInt?: boolean, lineOffset?: number }} options
 */
function transformCodeSegment(segment, options) {
  const roundInt = Boolean(options.roundInt);
  const lineOffset = options.lineOffset ?? 1;
  let rpxCallCount = 0;
  let rpxLiteralCount = 0;
  /** @type {{ line: number, expr: string }[]} */
  const unresolvedCalls = [];

  const lineAt = (text, idx) => {
    let lines = lineOffset;
    for (let i = 0; i < idx; i++) {
      if (text.charCodeAt(i) === 10)
        lines++;
    }
    return lines;
  };

  // 1) rpx(数字) / 容错 -rpx(数字)（跳过 @function rpx(...) 定义）
  let out = segment.replace(
    /(@function\s+rpx\s*\([^)]*\))|(?<![\w.-])(-)?\brpx\(\s*([^()]+?)\s*\)/g,
    (match, fnDef, leadingMinus, arg, offset, full) => {
      if (fnDef !== undefined)
        return match;
      const trimmed = arg.trim();
      const numMatch = /^(-?\d+(?:\.\d+)?)$/.exec(trimmed);
      if (!numMatch) {
        unresolvedCalls.push({ line: lineAt(full, offset), expr: match });
        return match;
      }
      const raw = Number.parseFloat(numMatch[1]);
      const val = leadingMinus ? -raw : raw;
      rpxCallCount++;
      return formatPx(val, false);
    },
  );

  // 2) 字面 <num>rpx → px（750rpx = 390px）
  out = out.replace(/(?<![\w.])(-?\d+(?:\.\d+)?)rpx\b/g, (_match, numStr) => {
    const rpxVal = Number.parseFloat(numStr);
    const pxVal = (rpxVal * 390) / 750;
    rpxLiteralCount++;
    return formatPx(pxVal, roundInt);
  });

  return { text: out, rpxCallCount, rpxLiteralCount, unresolvedCalls };
}

/**
 * 对完整源码做注释安全的 rpx → px 转换
 * @param {string} source
 * @param {{ roundInt?: boolean, isMarkup?: boolean }} [options]
 */
export function convertRpxText(source, options = {}) {
  const roundInt = Boolean(options.roundInt);
  const isMarkup = Boolean(options.isMarkup);

  // 跳过项：HTML 注释（仅模板文件）、块注释 /* */、行注释 //（不误伤 http:// / ws://）、url(...)、@function rpx(...) { ... }
  const tokenRe = isMarkup
    ? /<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*|url\([^)]*\)|@function\s+rpx\s*\([^)]*\)\s*\{[^}]*\}/g
    : /\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*|url\([^)]*\)|@function\s+rpx\s*\([^)]*\)\s*\{[^}]*\}/g;

  let out = '';
  let lastIndex = 0;
  let currentLine = 1;
  let rpxCallCount = 0;
  let rpxLiteralCount = 0;
  /** @type {{ line: number, expr: string }[]} */
  const unresolvedCalls = [];

  const countNewlines = (str) => {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) === 10)
        n++;
    }
    return n;
  };

  for (const m of source.matchAll(tokenRe)) {
    const start = m.index ?? 0;
    if (start > lastIndex) {
      const codeChunk = source.slice(lastIndex, start);
      const res = transformCodeSegment(codeChunk, { roundInt, lineOffset: currentLine });
      out += res.text;
      rpxCallCount += res.rpxCallCount;
      rpxLiteralCount += res.rpxLiteralCount;
      unresolvedCalls.push(...res.unresolvedCalls);
      currentLine += countNewlines(codeChunk);
    }
    const skipped = m[0];
    out += skipped;
    currentLine += countNewlines(skipped);
    lastIndex = start + skipped.length;
  }

  if (lastIndex < source.length) {
    const tail = source.slice(lastIndex);
    const res = transformCodeSegment(tail, { roundInt, lineOffset: currentLine });
    out += res.text;
    rpxCallCount += res.rpxCallCount;
    rpxLiteralCount += res.rpxLiteralCount;
    unresolvedCalls.push(...res.unresolvedCalls);
  }

  return {
    output: out,
    changed: out !== source,
    rpxCallCount,
    rpxLiteralCount,
    unresolvedCalls,
  };
}

/** @param {string[]} inputPaths */
function collectTargetFiles(inputPaths) {
  /** @type {string[]} */
  const files = [];
  const walk = (p) => {
    const st = statSync(p);
    if (st.isFile()) {
      if (TARGET_EXTS.has(extname(p)))
        files.push(p);
      return;
    }
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      if (entry.name.startsWith('.'))
        continue;
      const full = join(p, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name))
          walk(full);
      }
      else if (TARGET_EXTS.has(extname(entry.name))) {
        files.push(full);
      }
    }
  };
  for (const p of inputPaths)
    walk(resolve(p));
  return files;
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const roundInt = args.includes('--round-int');
  const paths = args.filter(a => !a.startsWith('--'));

  if (paths.length === 0) {
    console.error('用法：node scripts/convert-rpx.mjs [--write] [--round-int] <文件或目录...>');
    process.exit(2);
  }

  const cwd = process.cwd();
  const files = collectTargetFiles(paths);
  let totalFilesChanged = 0;
  let totalCalls = 0;
  let totalLiterals = 0;
  let totalUnresolved = 0;

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const ext = extname(file);
    const res = convertRpxText(raw, {
      roundInt,
      isMarkup: ext === '.vue' || ext === '.uvue',
    });
    const rel = relative(cwd, file).replace(/\\/g, '/');

    if (res.changed) {
      totalFilesChanged++;
      totalCalls += res.rpxCallCount;
      totalLiterals += res.rpxLiteralCount;
      if (write)
        writeFileSync(file, res.output, 'utf8');
      console.log(
        `[${write ? 'WRITE' : 'DRY'}] ${rel}  rpx()=${res.rpxCallCount}  literal=${res.rpxLiteralCount}`,
      );
    }

    for (const u of res.unresolvedCalls) {
      totalUnresolved++;
      console.warn(`[WARN] ${rel}:${u.line} 含非字面参数，需人工处理：${u.expr}`);
    }
  }

  console.log(
    `\n[convert-rpx] 扫描 ${files.length} 个文件，${write ? '已更新' : '待更新'} ${totalFilesChanged} 个`
    + `（rpx() ${totalCalls} 处，字面 rpx ${totalLiterals} 处，未自动处理 ${totalUnresolved} 处）`,
  );
  if (!write && totalFilesChanged > 0)
    console.log('提示：追加 --write 执行原地写入。');
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli)
  main();
