#!/usr/bin/env node
/**
 * 旧版 uniapp/src 迁移基线只读扫描脚本
 *
 * 用法：
 *   node scripts/scan-legacy.mjs          # 表格输出
 *   node scripts/scan-legacy.mjs --json   # JSON 输出
 *
 * 约定：
 * - 只读扫描 ../uniapp/src，跳过 uni_modules / node_modules / static 与隐藏目录
 * - 按文件类型先剥离注释，避免注释里的示例/说明污染计数
 * - 条件编译指令（#ifdef / #ifndef / #endif）本身写在注释里，剥离注释时保留
 * - 所有数字以本脚本输出为准，不要手抄旧文档里的估算值
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY_SRC = resolve(HERE, '../../uniapp/src');
const SKIP_DIRS = new Set(['uni_modules', 'node_modules', 'static', 'unpackage']);
const EXTS = new Set(['.vue', '.ts', '.scss', '.css']);

/** @returns {string[]} */
function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.'))
      continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name))
        out.push(...collectFiles(full));
    }
    else if (EXTS.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

/** 剥离 CSS/SCSS 注释（保留条件编译指令） */
function stripStyleComments(s, keepConditionals) {
  return s.replace(/\/\*[\s\S]*?\*\//g, (m) => {
    if (keepConditionals && /#(?:if|endif|else)/.test(m))
      return m;
    return ' ';
  });
}

/** 剥离 JS/TS/SCSS 注释（保护字符串字面量，保留条件编译指令） */
function stripJsComments(s, keepConditionals) {
  return s.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (m, str) => {
      if (str !== undefined)
        return str;
      if (keepConditionals && /#(?:if|endif|else)/.test(m))
        return m;
      return ' ';
    },
  );
}

/** 剥离 HTML 注释（保留条件编译注释 <!-- #ifdef ... -->） */
function stripHtmlComments(s, keepConditionals) {
  return s.replace(/<!--[\s\S]*?-->/g, (m) => {
    if (keepConditionals && /#(?:if|endif|else)/.test(m))
      return m;
    return ' ';
  });
}

/**
 * 把单个文件拆成不同语义视图
 * - style: 样式块（去注释）
 * - template: 模板（去注释）
 * - script: 脚本块（去注释）
 * - cond: 保留条件编译指令的全文（用于统计 #ifdef）
 * - isVue: 是否 .vue
 */
function parseFile(file) {
  const raw = readFileSync(file, 'utf8');
  const ext = extname(file);
  if (ext === '.vue') {
    const styles = [...raw.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n');
    const scripts = [...raw.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
    const templates = raw
      .replace(/<style[^>]*>[\s\S]*?<\/style>/g, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/g, ' ')
      .replace(/<route[^>]*>[\s\S]*?<\/route>/g, ' ');
    return {
      isVue: true,
      style: stripJsComments(styles, false),
      template: stripHtmlComments(templates, false),
      script: stripJsComments(scripts, false),
      cond: [
        stripHtmlComments(templates, true),
        stripJsComments(scripts, true),
        stripJsComments(styles, true),
      ].join('\n'),
    };
  }
  if (ext === '.ts') {
    const stripped = stripJsComments(raw, false);
    return { isVue: false, style: '', template: '', script: stripped, cond: stripJsComments(raw, true) };
  }
  // .scss / .css
  const stripped = ext === '.css' ? stripStyleComments(raw, false) : stripJsComments(raw, false);
  const cond = ext === '.css' ? stripStyleComments(raw, true) : stripJsComments(raw, true);
  return { isVue: false, style: stripped, template: '', script: '', cond };
}

const files = collectFiles(LEGACY_SRC).map(file => ({ file, rel: relative(LEGACY_SRC, file).replace(/\\/g, '/'), ...parseFile(file) }));

/** @type {{id:string,label:string,note:string,scope:'all'|'style'|'vue-style'|'template+script'|'cond'|'script',pattern:RegExp}[]} */
const METRICS = [
  { id: 'rpx-literal', label: '字面 rpx（如 12rpx）', note: '', scope: 'all', pattern: /(?<![\w.])-?\d+(?:\.\d+)?rpx\b/g },
  { id: 'rpx-call', label: 'rpx() 数值调用', note: '不含函数定义 rpx($px)', scope: 'all', pattern: /\brpx\(\s*-?\d+(?:\.\d+)?\s*\)/g },
  { id: 'gap-decl', label: 'gap / row-gap / column-gap 声明', note: '', scope: 'style', pattern: /(?:^|[\s;{])(?:row-|column-)?gap\s*:/g },
  { id: 'gap-class', label: '.gap-* 原子类使用', note: '模板+脚本', scope: 'template+script', pattern: /\bgap-(?:[xy]-)?\d+\b/g },
  { id: 'mixin-list-row', label: '@include list-row / nav-back-row', note: '', scope: 'style', pattern: /@include\s+(?:list-row|nav-back-row)\(/g },
  { id: 'sticky-top-use', label: '.sticky-top 使用', note: '模板+脚本', scope: 'template+script', pattern: /\bsticky-top\b/g },
  { id: 'sticky-top-def', label: '.sticky-top 定义', note: '样式', scope: 'style', pattern: /\.sticky-top\b/g },
  { id: 'position-sticky', label: 'position: sticky 声明', note: '', scope: 'style', pattern: /position\s*:\s*sticky\b/g },
  { id: 'display-flex', label: 'display: flex 声明', note: '仅 .vue 样式块', scope: 'vue-style', pattern: /display\s*:\s*flex\b/g },
  { id: 'display-grid', label: 'display: grid 声明', note: '', scope: 'style', pattern: /display\s*:\s*grid\b/g },
  { id: 'display-block-inline', label: 'display: block/inline* 声明', note: '', scope: 'style', pattern: /display\s*:\s*(?:block|inline(?:-block|-flex)?)\b/g },
  { id: 'pseudo-element', label: '伪元素 ::before / ::after', note: '', scope: 'style', pattern: /::(?:before|after)\b/g },
  { id: 'structural-pseudo', label: ':not() / :first-child / :last-child / :nth-child', note: '', scope: 'style', pattern: /:not\(|:first-child|:last-child|:nth-child/g },
  { id: 'sibling-selector', label: '兄弟选择器 & + & / & ~ &', note: '', scope: 'style', pattern: /&\s*[+~]\s*&/g },
  { id: 'ifdef-app-plus', label: '#ifdef APP-PLUS', note: '', scope: 'cond', pattern: /#if(?:n)?def\s+APP-PLUS\b/g },
  { id: 'ifdef-h5', label: '#ifdef H5', note: '含 #ifndef H5', scope: 'cond', pattern: /#if(?:n)?def\s+H5\b/g },
  { id: 'plus-call', label: 'plus.* 调用', note: '', scope: 'script', pattern: /\bplus\.[a-zA-Z_$]/g },
];

function getScopeText(f, scope) {
  switch (scope) {
    case 'all': return `${f.style}\n${f.template}\n${f.script}`;
    case 'style': return f.style;
    case 'vue-style': return f.isVue ? f.style : '';
    case 'template+script': return `${f.template}\n${f.script}`;
    case 'cond': return f.cond;
    case 'script': return f.script;
    default: return '';
  }
}

function countMatches(text, pattern) {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  let n = 0;
  while (re.exec(text) !== null) n++;
  return n;
}

/** 统计 .flex 原子类使用（class 属性里含 flex 词元） */
function scanFlexClasses(f) {
  const stats = { usage: 0, withRow: 0, noRowNoCol: 0 };
  if (!f.isVue) return stats;
  for (const m of f.template.matchAll(/\bclass="([^"]*)"/g)) {
    const tokens = m[1].split(/\s+/).filter(Boolean);
    if (!tokens.includes('flex')) continue;
    stats.usage++;
    if (tokens.includes('flex-row')) stats.withRow++;
    else if (!tokens.includes('flex-col')) stats.noRowNoCol++;
  }
  return stats;
}

/**
 * 后代选择器启发式统计：
 * 在样式规则的选择器片段中，找「两个简单选择器之间仅以空白连接且不含 > + ~」的情况
 */
function countDescendantSelectors(f) {
  let n = 0;
  for (const m of f.style.matchAll(/([^{};]+)\{/g)) {
    const selectorList = m[1].trim();
    if (!selectorList || selectorList.startsWith('@') || /[:=]/.test(selectorList.replace(/:[\w-]+/g, '')))
      continue;
    for (const sel of selectorList.split(',')) {
      const part = sel.trim();
      if (!part || /[>+~]/.test(part)) continue;
      // 至少出现「类/ID 选择器 + 空白 + 另一个类/ID/标签选择器」
      if (/(?:\.[\w-]+|#[\w-]+|\[[^\]]+\])\s+(?:\.[\w-]+|#[\w-]+|\[[^\]]+\]|[a-z][\w-]*\b)/i.test(part))
        n++;
    }
  }
  return n;
}

const result = {
  source: LEGACY_SRC,
  filesScanned: files.length,
  metrics: {},
  flexClasses: { usage: 0, withRow: 0, noRowNoCol: 0 },
  descendantSelectors: { total: 0, byFile: [] },
};

for (const metric of METRICS) {
  const byFile = [];
  let total = 0;
  for (const f of files) {
    const n = countMatches(getScopeText(f, metric.scope), metric.pattern);
    if (n > 0) {
      total += n;
      byFile.push({ file: f.rel, count: n });
    }
  }
  byFile.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
  result.metrics[metric.id] = { label: metric.label, note: metric.note, total, byFile };
}

for (const f of files) {
  const flex = scanFlexClasses(f);
  result.flexClasses.usage += flex.usage;
  result.flexClasses.withRow += flex.withRow;
  result.flexClasses.noRowNoCol += flex.noRowNoCol;

  const desc = countDescendantSelectors(f);
  if (desc > 0) {
    result.descendantSelectors.total += desc;
    result.descendantSelectors.byFile.push({ file: f.rel, count: desc });
  }
}
result.descendantSelectors.byFile.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
}
else {
  const pad = (s, n) => String(s).padEnd(n);
  console.log(`旧版基线扫描（只读）：${LEGACY_SRC}`);
  console.log(`扫描文件数：${result.filesScanned}（.vue/.ts/.scss/.css，排除 uni_modules/static）\n`);
  console.log(`${pad('指标', 52)}${pad('数量', 8)}主要文件`);
  console.log('-'.repeat(110));
  for (const metric of METRICS) {
    const m = result.metrics[metric.id];
    const top = m.byFile.slice(0, 4).map(x => `${x.file}(${x.count})`).join(', ');
    console.log(`${pad(metric.label, 52)}${pad(m.total, 8)}${top}`);
  }
  const fc = result.flexClasses;
  console.log(`${pad('.flex 原子类使用（class 属性）', 52)}${pad(fc.usage, 8)}flex-row: ${fc.withRow}，未配 flex-row/flex-col: ${fc.noRowNoCol}`);
  console.log(`${pad('后代选择器（启发式，规则条数）', 52)}${pad(result.descendantSelectors.total, 8)}${result.descendantSelectors.byFile.slice(0, 4).map(x => `${x.file}(${x.count})`).join(', ')}`);
  console.log('\n提示：用 `node scripts/scan-legacy.mjs --json` 获取逐文件明细。');
}
