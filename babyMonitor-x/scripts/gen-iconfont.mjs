#!/usr/bin/env node
/**
 * gen-iconfont.mjs — 为 babyMonitor-x（uni-app x 蒸汽模式）生成 38 字形单色图标字体
 *
 * 核心管线：
 * 1. 只读 ../design/宝宝监控App-图标库/（仓根公共设计资产目录），产物全部写到 babyMonitor-x/
 * 2. 沿用既有 34 个码点（0xE900~0xE921），稳定追加缺失的 4 个单色图标（error / radar-f1 / radar-f3 / radar-off）
 * 3. 动态解析每个 SVG 的 viewBox（支持 24×24、28×28 及 25×14/18×14/16×14 非正方形图标），等比居中到 1000×1000 em 框
 * 4. 使用 svgpath(...).abs().unshort().unarc() 将全部弧线精确转为三次贝塞尔，再均匀采样为高密度闭合轮廓（规避 TrueType 二次/三次曲线差异）
 * 5. 支持反白镂空元素（如 ic-error.svg 的白色感叹号）：直线描边生成无自交单闭合胶囊轮廓并取反绕向，保证 TrueType nonzero 正确镂空
 * 6. 纵向对齐 [DESCENT=-150, ASCENT=850]（跨度 1000=UPM），确保图标在 <text> 1em 框内严格垂直居中
 * 7. 同步生成静态强类型映射 constants/iconGlyphs.ts（供 <AppIcon> Unicode 直显使用）
 *
 * 用法（在 babyMonitor-x/ 下）：
 *   node scripts/gen-iconfont.mjs
 */
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(PROJECT_ROOT, '..');
const LEGACY_ROOT = resolve(PROJECT_ROOT, '../uniapp');
const LIB_DIR = join(REPO_ROOT, 'design', '宝宝监控App-图标库');
const LEGACY_CODEPOINTS_FILE = join(LIB_DIR, 'iconfont', 'baby-monitor.json');
const EMPTY_TTF_FILE = join(LEGACY_ROOT, 'scripts', 'iconfont.empty.json');

const OUT_FONT_DIR = join(PROJECT_ROOT, 'static', 'fonts');
const OUT_TTF = join(OUT_FONT_DIR, 'baby-monitor.ttf');
const OUT_CODEPOINTS = join(OUT_FONT_DIR, 'baby-monitor.json');
const OUT_GLYPHS_TS = join(PROJECT_ROOT, 'constants', 'iconGlyphs.ts');

const FAMILY = 'baby-monitor';
const PREFIX = 'bmi-';
const UPM = 1000;
const ASCENT = 850;
const DESCENT = -150; // ASCENT - DESCENT === UPM
const CIRCLE_SEGS = 24;
const CUBIC_STEPS = 16;

/** 优先从当前工程解析依赖，缺失时回退至同仓 ../uniapp/node_modules */
function loadDep(pkgName) {
  const localRequire = createRequire(join(PROJECT_ROOT, 'package.json'));
  try {
    return localRequire(pkgName);
  }
  catch {
    const legacyRequire = createRequire(join(LEGACY_ROOT, 'package.json'));
    return legacyRequire(pkgName);
  }
}

const svgpath = loadDep('svgpath');
const { TTFWriter } = loadDep('fonteditor-core');

const num = (v, d = 0) => (v === undefined ? d : Number.parseFloat(v));
const f = x => Number.parseFloat(x);

function isWhitePaint(val) {
  if (!val)
    return false;
  const s = val.trim().toLowerCase();
  return s === '#fff' || s === '#ffffff' || s === 'white';
}

/* ---------- 解析 viewBox 与 SVG 元素 ---------- */
function parseViewBox(svg, fileName) {
  const vbMatch = /viewBox="([^"]+)"/i.exec(svg);
  if (vbMatch) {
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number.parseFloat);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0)
      return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] };
  }
  const wMatch = /\bwidth="(\d+(?:\.\d+)?)"/i.exec(svg);
  const hMatch = /\bheight="(\d+(?:\.\d+)?)"/i.exec(svg);
  if (wMatch && hMatch)
    return { minX: 0, minY: 0, width: f(wMatch[1]), height: f(hMatch[1]) };
  throw new Error(`${fileName} 缺少合法 viewBox 或宽高属性`);
}

function parseSvg(svg, fileName) {
  if (/transform=/i.test(svg))
    throw new Error(`${fileName} 含 transform 属性，本管线未支持`);
  if (/<(circle|rect|ellipse|line|path|polygon|polyline)\b[^>]*[^/]>/i.test(svg))
    throw new Error(`${fileName} 含非自闭合图形标签，请先规范化为自闭合标签`);

  const elements = [];
  const re = /<(circle|rect|ellipse|line|path)\b([^>]*?)\/>/g;
  for (const m of svg.matchAll(re)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([a-z0-9-]+)="([^"]*)"/gi))
      attrs[a[1]] = a[2];
    elements.push({ tag: m[1], attrs });
  }
  return elements;
}

/* ---------- 形状 → 路径 d ---------- */
function shapeToD(tag, a) {
  if (tag === 'circle') {
    const cx = num(a.cx);
    const cy = num(a.cy);
    const r = f(a.r);
    return `M ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} Z`;
  }
  if (tag === 'ellipse') {
    const cx = num(a.cx);
    const cy = num(a.cy);
    const rx = f(a.rx);
    const ry = f(a.ry);
    return `M ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy} Z`;
  }
  if (tag === 'rect') {
    const x = num(a.x);
    const y = num(a.y);
    const w = f(a.width);
    const h = f(a.height);
    const r = Math.min(num(a.rx), w / 2, h / 2);
    if (!r)
      return `M ${x} ${y} H ${x + w} V ${y + h} H ${x} Z`;
    return `M ${x + r} ${y} H ${x + w - r} A ${r} ${r} 0 0 1 ${x + w} ${y + r} V ${y + h - r} A ${r} ${r} 0 0 1 ${x + w - r} ${y + h} H ${x + r} A ${r} ${r} 0 0 1 ${x} ${y + h - r} V ${y + r} A ${r} ${r} 0 0 1 ${x + r} ${y} Z`;
  }
  if (tag === 'line')
    return `M ${f(a.x1)} ${f(a.y1)} L ${f(a.x2)} ${f(a.y2)}`;
  return null;
}

/* ---------- 路径采样（已完成 abs/unshort/unarc，仅含 M/L/H/V/C/Q/Z） ---------- */
function sampleSegments(segs, closeForFill) {
  const polylines = [];
  let pts = [];
  let cur = [0, 0];
  let subStart = [0, 0];

  const pushPt = (x, y) => {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(x - prev[0], y - prev[1]) > 1e-6)
      pts.push([x, y]);
  };

  const sampleCubic = (p0, c1, c2, p1) => {
    for (let i = 1; i <= CUBIC_STEPS; i++) {
      const t = i / CUBIC_STEPS;
      const u = 1 - t;
      pushPt(
        u * u * u * p0[0] + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * p1[0],
        u * u * u * p0[1] + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * p1[1],
      );
    }
  };

  for (const s of segs) {
    const [cmd, ...v] = s;
    if (cmd === 'M') {
      if (pts.length > 0)
        polylines.push(pts);
      cur = [v[0], v[1]];
      subStart = [v[0], v[1]];
      pts = [[cur[0], cur[1]]];
    }
    else if (cmd === 'L') {
      cur = [v[0], v[1]];
      pushPt(cur[0], cur[1]);
    }
    else if (cmd === 'H') {
      cur = [v[0], cur[1]];
      pushPt(cur[0], cur[1]);
    }
    else if (cmd === 'V') {
      cur = [cur[0], v[0]];
      pushPt(cur[0], cur[1]);
    }
    else if (cmd === 'C') {
      const p1 = [v[4], v[5]];
      sampleCubic(cur, [v[0], v[1]], [v[2], v[3]], p1);
      cur = p1;
    }
    else if (cmd === 'Q') {
      const p1 = [v[2], v[3]];
      const c1 = [cur[0] + (v[0] - cur[0]) * 2 / 3, cur[1] + (v[1] - cur[1]) * 2 / 3];
      const c2 = [p1[0] + (v[0] - p1[0]) * 2 / 3, p1[1] + (v[1] - p1[1]) * 2 / 3];
      sampleCubic(cur, c1, c2, p1);
      cur = p1;
    }
    else if (cmd === 'Z') {
      if (pts.length > 0) {
        if (!closeForFill) {
          // 描边闭合时需要显式回到起点以绘出收口边
          const first = pts[0];
          const last = pts[pts.length - 1];
          if (pts.length > 1 && Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-6)
            pts.push([first[0], first[1]]);
        }
        polylines.push(pts);
      }
      cur = subStart;
      pts = [];
    }
  }
  if (pts.length > 0)
    polylines.push(pts);
  return polylines;
}

/* ---------- 描边 → 轮廓 ---------- */
function capsuleContour(x1, y1, x2, y2, width) {
  const r = width / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const baseAngle = Math.atan2(dy, dx);
  const halfSteps = CIRCLE_SEGS / 2;
  const contour = [];
  for (let i = 0; i <= halfSteps; i++) {
    const a = baseAngle - Math.PI / 2 + (i / halfSteps) * Math.PI;
    contour.push({ x: x2 + r * Math.cos(a), y: y2 + r * Math.sin(a), onCurve: true });
  }
  for (let i = 0; i <= halfSteps; i++) {
    const a = baseAngle + Math.PI / 2 + (i / halfSteps) * Math.PI;
    contour.push({ x: x1 + r * Math.cos(a), y: y1 + r * Math.sin(a), onCurve: true });
  }
  return contour;
}

function strokeToContours(polylines, width, isCutout) {
  const r = width / 2;
  const contours = [];
  if (isCutout) {
    for (const pts of polylines) {
      for (let i = 0; i < pts.length - 1; i++)
        contours.push(capsuleContour(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], width));
    }
    return contours;
  }
  const cap = (x, y) => {
    const contour = [];
    for (let i = 0; i < CIRCLE_SEGS; i++) {
      const a = (i / CIRCLE_SEGS) * Math.PI * 2;
      contour.push({ x: x + r * Math.cos(a), y: y + r * Math.sin(a), onCurve: true });
    }
    return contour;
  };
  for (const pts of polylines) {
    contours.push(cap(pts[0][0], pts[0][1]));
    for (let i = 0; i < pts.length - 1; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[i + 1];
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6)
        continue;
      const nx = (-dy / len) * r;
      const ny = (dx / len) * r;
      contours.push([
        { x: x1 + nx, y: y1 + ny, onCurve: true },
        { x: x2 + nx, y: y2 + ny, onCurve: true },
        { x: x2 - nx, y: y2 - ny, onCurve: true },
        { x: x1 - nx, y: y1 - ny, onCurve: true },
      ]);
    }
    for (let i = 1; i < pts.length; i++)
      contours.push(cap(pts[i][0], pts[i][1]));
  }
  return contours;
}

function fillToContours(segs) {
  const polylines = sampleSegments(segs, true);
  return polylines
    .filter(pts => pts.length >= 3)
    .map(pts => pts.map(([x, y]) => ({ x, y, onCurve: true })));
}

function signedArea(contour) {
  let a = 0;
  for (let i = 0; i < contour.length; i++) {
    const p = contour[i];
    const q = contour[(i + 1) % contour.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

function orientContour(contour, isCutout) {
  // SVG Y 轴向下；翻转到 TTF Y 轴向上后，signedArea > 0 变顺时针（实心），< 0 变逆时针（镂空）
  const area = signedArea(contour);
  if ((!isCutout && area < 0) || (isCutout && area > 0))
    contour.reverse();
  return contour;
}

function svgToFontContours(svg, fileName) {
  const vb = parseViewBox(svg, fileName);
  const maxDim = Math.max(vb.width, vb.height);
  const scale = UPM / maxDim;
  const offsetX = (UPM - vb.width * scale) / 2;
  const offsetY = (UPM - vb.height * scale) / 2;

  const rawList = [];
  for (const { tag, attrs } of parseSvg(svg, fileName)) {
    const strokeW = attrs.stroke && attrs.stroke !== 'none' ? num(attrs['stroke-width'], 1) : 0;
    const fillWanted = attrs.fill && attrs.fill !== 'none';
    const d = tag === 'path' ? attrs.d : shapeToD(tag, attrs);
    if (!d)
      continue;
    // 关键：使用 svgpath().abs().unshort().unarc()，由成熟实现完成 SVG 弧 → 三次贝塞尔
    const segs = svgpath(d).abs().unshort().unarc().segments;
    if (strokeW > 0) {
      const cutout = isWhitePaint(attrs.stroke);
      for (const c of strokeToContours(sampleSegments(segs, false), strokeW, cutout))
        rawList.push(orientContour(c, cutout));
    }
    else if (fillWanted) {
      const cutout = isWhitePaint(attrs.fill);
      for (const c of fillToContours(segs))
        rawList.push(orientContour(c, cutout));
    }
  }

  return rawList.map(contour =>
    contour.map(p => ({
      x: Math.round((p.x - vb.minX) * scale + offsetX),
      y: Math.round((vb.height - (p.y - vb.minY)) * scale + offsetY + DESCENT),
      onCurve: p.onCurve,
    })),
  );
}

/* ---------- 收集全部 38 个单色图标并分配稳定码点 ---------- */
const svgFiles = readdirSync(LIB_DIR)
  .filter(fName => fName.startsWith('ic-') && fName.endsWith('.svg') && fName !== 'ic-monitor-wave.svg')
  .sort();

if (svgFiles.length !== 38) {
  console.error(`[gen-iconfont] 预期 38 个单色图标，实际 ${svgFiles.length} 个，请核对设计库：${LIB_DIR}`);
  process.exit(1);
}

const baseCodepoints = existsSync(OUT_CODEPOINTS)
  ? JSON.parse(readFileSync(OUT_CODEPOINTS, 'utf8'))
  : JSON.parse(readFileSync(LEGACY_CODEPOINTS_FILE, 'utf8'));

/** @type {Record<string, number>} */
const codepoints = { ...baseCodepoints };
let nextCodepoint = Math.max(0xE900 - 1, ...Object.values(codepoints)) + 1;

const allNames = svgFiles.map(fn => fn.replace(/^ic-/, '').replace(/\.svg$/, ''));
const addedNames = [];
for (const name of allNames) {
  if (codepoints[name] === undefined) {
    codepoints[name] = nextCodepoint++;
    addedNames.push(name);
  }
}

const sortedNames = Object.keys(codepoints).sort();
if (sortedNames.length !== 38) {
  console.error(`[gen-iconfont] 码表数量 ${sortedNames.length} 与图标库 38 不一致`);
  process.exit(1);
}

/* ---------- 组装 TTF ---------- */
const emptyTtf = JSON.parse(readFileSync(EMPTY_TTF_FILE, 'utf8'));
const glyphs = [];
let maxPoints = 0;
let maxContours = 0;

for (const name of sortedNames) {
  const fileName = `ic-${name}.svg`;
  const svg = readFileSync(join(LIB_DIR, fileName), 'utf8');
  const contours = svgToFontContours(svg, fileName);
  if (contours.length === 0)
    throw new Error(`${fileName} 未解析出任何有效轮廓`);

  const xs = contours.flatMap(c => c.map(p => p.x));
  const ys = contours.flatMap(c => c.map(p => p.y));
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  maxPoints = Math.max(maxPoints, contours.reduce((s, c) => s + c.length, 0));
  maxContours = Math.max(maxContours, contours.length);

  glyphs.push({
    name: `${PREFIX}${name}`,
    unicode: [codepoints[name]],
    advanceWidth: UPM,
    leftSideBearing: xMin,
    xMin,
    yMin,
    xMax,
    yMax,
    contours,
  });
}

const lsbList = glyphs.map(g => g.leftSideBearing);
const rsbList = glyphs.map(g => g.advanceWidth - g.xMax);
const ttfObj = {
  ...emptyTtf,
  head: { ...emptyTtf.head, unitsPerEm: UPM, created: Date.now(), modified: Date.now() },
  name: {
    ...emptyTtf.name,
    fontFamily: FAMILY,
    fullName: FAMILY,
    postScriptName: FAMILY,
    uniqueSubFamily: `${FAMILY} Regular`,
    version: 'Version 2.0',
  },
  hhea: {
    ...emptyTtf.hhea,
    ascent: ASCENT,
    descent: DESCENT,
    advanceWidthMax: UPM,
    minLeftSideBearing: Math.min(...lsbList),
    minRightSideBearing: Math.min(...rsbList),
    xMaxExtent: Math.max(...glyphs.map(g => g.xMax)),
    numOfLongHorMetrics: glyphs.length,
  },
  'OS/2': {
    ...emptyTtf['OS/2'],
    sTypoAscender: ASCENT,
    sTypoDescender: DESCENT,
    usWinAscent: ASCENT,
    usWinDescent: Math.abs(DESCENT),
  },
  maxp: { ...emptyTtf.maxp, numGlyphs: glyphs.length, maxPoints, maxContours },
  glyf: glyphs,
};

const ttfBuf = Buffer.from(new TTFWriter().write(ttfObj));
mkdirSync(OUT_FONT_DIR, { recursive: true });
writeFileSync(OUT_TTF, ttfBuf);

const sortedCodepoints = Object.fromEntries(sortedNames.map(n => [n, codepoints[n]]));
writeFileSync(OUT_CODEPOINTS, `${JSON.stringify(sortedCodepoints, null, 2)}\n`, 'utf8');

/* ---------- 生成 constants/iconGlyphs.ts ---------- */
const typeUnion = sortedNames
  .map((name, idx) => `${idx === 0 ? '  = | ' : '    | '}'${name}'`)
  .join('\n');
const mapLines = sortedNames
  .map((name) => {
    const hex = codepoints[name].toString(16).toUpperCase().padStart(4, '0');
    return `  '${name}': '\\u${hex}',`;
  })
  .join('\n');

const tsOut = `/**
 * 单色交互图标字形码表（38 枚，配套 /static/fonts/baby-monitor.ttf）
 *
 * 本文件由 scripts/gen-iconfont.mjs 自动生成，请勿手改。
 * 供 <AppIcon> 组件在 uni-app x 蒸汽模式下通过 <text> Unicode 直显。
 */

export type IconName
${typeUnion};

export const ICON_GLYPHS: Record<IconName, string> = {
${mapLines}
};
`;
writeFileSync(OUT_GLYPHS_TS, tsOut, 'utf8');

console.log(
  `[gen-iconfont] ✓ 已生成 ${sortedNames.length} 个字形`
  + `${addedNames.length > 0 ? `（新增：${addedNames.join(', ')}）` : ''}\n`
  + `  - ${OUT_TTF} (${ttfBuf.byteLength} B)\n`
  + `  - ${OUT_CODEPOINTS}\n`
  + `  - ${OUT_GLYPHS_TS}`,
);
