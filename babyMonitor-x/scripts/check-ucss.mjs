#!/usr/bin/env node
/**
 * uni-app x 蒸汽模式（UCSS + 宏 + 原生边界）静态合规校验脚本
 *
 * 用法（在 babyMonitor-x/ 下）：
 *   node scripts/check-ucss.mjs                       # 全量扫描当前工程
 *   node scripts/check-ucss.mjs components/ pages/    # 指定文件或目录
 *   node scripts/check-ucss.mjs --json                # JSON 机器可读输出
 *
 * 校验项（对应迁移计划 Phase 3 第 1 步）：
 * - no-rpx-literal / no-rpx-call：禁止残留字面 rpx 与 rpx() 调用
 * - no-css-gap / no-gap-class：禁止 Flex gap/row-gap/column-gap 与 .gap-* 原子类
 * - flex-missing-direction：style 中显式写 display: flex 必须同块显式写 flex-direction
 * - no-sticky：禁止 position: sticky 与 .sticky-top
 * - no-unsupported-display：禁止 display: grid / block / inline / inline-block / inline-flex
 * - no-descendant-selector：禁止扁平与嵌套后代选择器
 * - no-pseudo-element / no-structural-pseudo / no-sibling-selector：禁止 ::before/::after、:not/:first-child 等、兄弟组合符
 * - no-multi-font-family：禁止逗号分隔的多字体栈（App 端仅支持单字体名）
 * - no-css-lines：禁止已废弃的 CSS lines 属性（蒸汽模式请改用 <text :max-lines="N">）
 * - no-nullable-style：禁止 :style 绑定返回 undefined / null（蒸汽字节码 normalizeSharedDataStyle 会对空值调 Object.keys 崩溃）
 * - no-legacy-ifdef：禁止残留 #ifdef/#ifndef APP-PLUS 或 H5
 * - no-plus-or-utsandroid：禁止在业务 .uvue/.ts 中调用 plus.* 或直调 UTSAndroid
 *
 * 退出码：0 = 通过；1 = 存在违规项
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');
const SKIP_DIRS = new Set(['node_modules', 'unpackage', 'uni_modules', 'static', 'scripts', 'tests', 'types', 'dist', 'mock']);
const TARGET_EXTS = new Set(['.uvue', '.vue', '.scss', '.css', '.ts']);

/**
 * 保留换行符的注释剥离（保证行号精确对齐原文件）
 */
function blankPreservingLines(match) {
  return match.replace(/[^\n]/g, ' ');
}

function stripHtmlCommentsKeepLines(s, keepConditionals) {
  return s.replace(/<!--[\s\S]*?-->/g, (m) => {
    if (keepConditionals && /#(?:if|endif|else)/.test(m))
      return m;
    return blankPreservingLines(m);
  });
}

function stripCodeCommentsKeepLines(s, keepConditionals) {
  return s.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|url\([^)]*\))|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (m, str) => {
      if (str !== undefined)
        return str;
      if (keepConditionals && /#(?:if|endif|else)/.test(m))
        return m;
      return blankPreservingLines(m);
    },
  );
}

function stripCssCommentsKeepLines(s, keepConditionals) {
  return s.replace(/\/\*[\s\S]*?\*\//g, (m) => {
    if (keepConditionals && /#(?:if|endif|else)/.test(m))
      return m;
    return blankPreservingLines(m);
  });
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10)
      line++;
  }
  return line;
}

function lineSnippet(rawLines, line) {
  return (rawLines[line - 1] ?? '').trim();
}

function isIgnoredLine(rawLines, line) {
  const cur = rawLines[line - 1] ?? '';
  const prev = rawLines[line - 2] ?? '';
  return /ucss-ignore/.test(cur) || /ucss-ignore-next-line/.test(prev);
}

/** 按顶层逗号拆分选择器列表（忽略括号内的逗号） */
function splitSelectors(selectorList) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of selectorList) {
    if (ch === '(' || ch === '[')
      depth++;
    else if (ch === ')' || ch === ']')
      depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    }
    else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function isDescendantBranch(sel, hasRuleAncestor) {
  const s = sel.trim();
  if (!s)
    return false;
  if (/^[>+~]/.test(s))
    return false;
  if (hasRuleAncestor && !s.startsWith('&'))
    return true;
  if (s.startsWith('&')) {
    const rest = s.slice(1);
    if (/^\s+(?![>+~])/.test(rest))
      return true;
  }
  if (/[>+~]/.test(s))
    return false;
  return /(?:\.[\w-]+|#[\w-]+|\[[^\]]+\])\s+(?:\.[\w-]+|#[\w-]+|\[[^\]]+\]|[a-z][\w-]*\b)/i.test(s);
}

function isSiblingBranch(sel) {
  const s = sel.trim();
  if (!s)
    return false;
  return /(?:^|\s)[+~]\s*/.test(s) || /&\s*[+~]\s*&/.test(s);
}

/**
 * 解析样式块栈：同时检查
 * 1) 后代选择器（no-descendant-selector）
 * 2) 兄弟组合符（no-sibling-selector）
 * 3) display: flex 未显式声明 flex-direction（flex-missing-direction）
 */
function inspectStyleBlocks(styleText, baseLine, rawLines, relPath, issues) {
  /** @type {{ kind: 'rule'|'at'|'keyframes', selector: string, openLine: number, ownBody: string, flexLine: number | null }[]} */
  const stack = [];
  let buf = '';
  let bufStartIdx = 0;

  const pushIssue = (rule, line, message) => {
    if (isIgnoredLine(rawLines, line))
      return;
    issues.push({ file: relPath, line, rule, message, snippet: lineSnippet(rawLines, line) });
  };

  for (let i = 0; i < styleText.length; i++) {
    const ch = styleText[i];
    // 跳过 SCSS 插值 #{...}
    if (ch === '#' && styleText[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < styleText.length && depth > 0) {
        if (styleText[j] === '{')
          depth++;
        else if (styleText[j] === '}')
          depth--;
        j++;
      }
      const chunk = styleText.slice(i, j);
      if (buf.length === 0)
        bufStartIdx = i;
      buf += chunk;
      i = j - 1;
      continue;
    }

    if (ch === ';') {
      const stmt = buf.trim();
      if (stack.length > 0 && stmt) {
        const top = stack[stack.length - 1];
        top.ownBody += `${stmt};`;
        if (top.flexLine === null && /\bdisplay\s*:\s*flex\b/.test(stmt))
          top.flexLine = baseLine + lineNumberAt(styleText, bufStartIdx) - 1;
      }
      buf = '';
      continue;
    }

    if (ch === '{') {
      const prelude = buf.trim();
      const openLine = baseLine + lineNumberAt(styleText, bufStartIdx) - 1;
      buf = '';
      if (prelude.startsWith('@')) {
        const kind = /^@(?:-[a-z]+-)?keyframes\b/i.test(prelude) ? 'keyframes' : 'at';
        stack.push({ kind, selector: prelude, openLine, ownBody: '', flexLine: null });
      }
      else {
        let hasRuleAncestor = false;
        let insideKeyframes = false;
        for (let k = stack.length - 1; k >= 0; k--) {
          if (stack[k].kind === 'keyframes') {
            insideKeyframes = true;
            break;
          }
          if (stack[k].kind === 'rule') {
            hasRuleAncestor = true;
            break;
          }
        }
        if (!insideKeyframes) {
          for (const rawSel of splitSelectors(prelude)) {
            if (isDescendantBranch(rawSel, hasRuleAncestor))
              pushIssue('no-descendant-selector', openLine, `UCSS 不支持后代选择器：${rawSel.trim()}`);
            if (isSiblingBranch(rawSel))
              pushIssue('no-sibling-selector', openLine, `UCSS 不支持兄弟选择器：${rawSel.trim()}`);
          }
        }
        stack.push({ kind: 'rule', selector: prelude, openLine, ownBody: '', flexLine: null });
      }
      continue;
    }

    if (ch === '}') {
      const tailStmt = buf.trim();
      buf = '';
      const frame = stack.pop();
      if (frame && tailStmt) {
        frame.ownBody += `${tailStmt};`;
        if (frame.flexLine === null && /\bdisplay\s*:\s*flex\b/.test(tailStmt))
          frame.flexLine = baseLine + lineNumberAt(styleText, bufStartIdx) - 1;
      }
      if (frame && frame.flexLine !== null) {
        if (!/\bflex-direction\s*:/.test(frame.ownBody)) {
          pushIssue(
            'flex-missing-direction',
            frame.flexLine,
            '显式声明 display: flex 时须同块写明 flex-direction（UCSS 默认 column）',
          );
        }
      }
      continue;
    }

    if (buf.length === 0 && /\s/.test(ch))
      continue;
    if (buf.length === 0)
      bufStartIdx = i;
    buf += ch;
  }
}

/**
 * 扫描单个文件的源码并返回全部 UCSS / Vapor 合规问题
 * @param {string} raw
 * @param {string} relPath
 */
export function checkUcssSource(raw, relPath) {
  const ext = extname(relPath);
  const rawLines = raw.split(/\r?\n/);
  /** @type {{ file: string, line: number, rule: string, message: string, snippet: string }[]} */
  const issues = [];

  const scanRegex = (text, baseLine, pattern, rule, message, excludeMatch) => {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    for (const m of text.matchAll(re)) {
      if (excludeMatch && excludeMatch(m[0], text, m.index ?? 0))
        continue;
      const line = baseLine + lineNumberAt(text, m.index ?? 0) - 1;
      if (isIgnoredLine(rawLines, line))
        continue;
      issues.push({ file: relPath, line, rule, message, snippet: lineSnippet(rawLines, line) });
    }
  };

  /** @type {{ text: string, baseLine: number }[]} */
  const styleBlocks = [];
  /** @type {{ text: string, baseLine: number }[]} */
  const scriptBlocks = [];
  /** @type {{ text: string, baseLine: number }[]} */
  const templateBlocks = [];
  let condText = '';

  if (ext === '.uvue' || ext === '.vue') {
    for (const m of raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
      const openTagEnd = (m.index ?? 0) + m[0].indexOf('>') + 1;
      const baseLine = lineNumberAt(raw, openTagEnd);
      styleBlocks.push({ text: stripCodeCommentsKeepLines(m[1], false), baseLine });
    }
    for (const m of raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
      const openTagEnd = (m.index ?? 0) + m[0].indexOf('>') + 1;
      const baseLine = lineNumberAt(raw, openTagEnd);
      scriptBlocks.push({ text: stripCodeCommentsKeepLines(m[1], false), baseLine });
    }
    // 模板块（将 script/style 置空以保持精确行号）
    const templateMasked = raw
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/g, blankPreservingLines)
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, blankPreservingLines);
    templateBlocks.push({ text: stripHtmlCommentsKeepLines(templateMasked, false), baseLine: 1 });
    condText = raw;
  }
  else if (ext === '.scss' || ext === '.css') {
    const stripped = ext === '.css'
      ? stripCssCommentsKeepLines(raw, false)
      : stripCodeCommentsKeepLines(raw, false);
    styleBlocks.push({ text: stripped, baseLine: 1 });
    condText = raw;
  }
  else if (ext === '.ts') {
    scriptBlocks.push({ text: stripCodeCommentsKeepLines(raw, false), baseLine: 1 });
    condText = raw;
  }

  // 1) 样式规则检查
  for (const blk of styleBlocks) {
    scanRegex(blk.text, blk.baseLine, /(?<![\w.])-?\d+(?:\.\d+)?rpx\b/g, 'no-rpx-literal', '蒸汽模式 App 禁止使用 rpx，请改用 px/%');
    scanRegex(blk.text, blk.baseLine, /\brpx\(/g, 'no-rpx-call', '禁止残留 rpx() 调用，请直接写 px', (_m, text, idx) => {
      const prefix = text.slice(Math.max(0, idx - 16), idx);
      return /@function\s+$/.test(prefix);
    });
    scanRegex(blk.text, blk.baseLine, /(?:^|[\s;{])(?:row-|column-)?gap\s*:/g, 'no-css-gap', 'UCSS 不支持 Flex gap，请改用子元素 margin');
    scanRegex(blk.text, blk.baseLine, /position\s*:\s*sticky\b/g, 'no-sticky', 'UCSS 不支持 position: sticky，请改用顶部固定栏 + flex:1 滚动区');
    scanRegex(blk.text, blk.baseLine, /\.sticky-top\b/g, 'no-sticky', '禁止定义 .sticky-top 吸顶类');
    scanRegex(blk.text, blk.baseLine, /display\s*:\s*(?:grid|block|inline(?:-block|-flex)?)\b/g, 'no-unsupported-display', 'UCSS 仅支持 display: flex / none');
    scanRegex(blk.text, blk.baseLine, /::(?:before|after)\b/g, 'no-pseudo-element', 'UCSS 不支持 ::before / ::after 伪元素');
    scanRegex(blk.text, blk.baseLine, /:(?:not\(|first-child|last-child|nth-child)/g, 'no-structural-pseudo', 'UCSS 不支持结构伪类（:not/:first-child/:last-child/:nth-child）');
    scanRegex(blk.text, blk.baseLine, /font-family\s*:\s*[^;{}]+,[^;{}]+/g, 'no-multi-font-family', 'App 端 font-family 仅支持单字体名，不支持逗号回退列表');
    scanRegex(blk.text, blk.baseLine, /(?:^|[\s;{])lines\s*:/g, 'no-css-lines', 'uni-app x 蒸汽模式已废弃 CSS lines 属性，请改用 <text :max-lines="N">');
    inspectStyleBlocks(blk.text, blk.baseLine, rawLines, relPath, issues);
  }

  // 2) 模板检查
  for (const blk of templateBlocks) {
    scanRegex(blk.text, blk.baseLine, /(?<![\w.])-?\d+(?:\.\d+)?rpx\b/g, 'no-rpx-literal', '模板中禁止使用 rpx，请改用 px/%');
    scanRegex(blk.text, blk.baseLine, /\bgap-(?:[xy]-)?\d+\b/g, 'no-gap-class', '禁止使用 .gap-* 原子类，请改用子元素 margin');
    scanRegex(blk.text, blk.baseLine, /\bsticky-top\b/g, 'no-sticky', '禁止使用 .sticky-top 吸顶类');
    scanRegex(blk.text, blk.baseLine, /:style\s*=\s*"[^"]*\b(?:undefined|null)\b[^"]*"/g, 'no-nullable-style', '蒸汽字节码 :style 绑定禁止返回 undefined/null（请改用空对象 {}），否则 normalizeSharedDataStyle 调 Object.keys 会导致真机闪退');
  }

  // 3) 脚本检查
  for (const blk of scriptBlocks) {
    scanRegex(blk.text, blk.baseLine, /(?<![\w.])-?\d+(?:\.\d+)?rpx\b/g, 'no-rpx-literal', '脚本行内样式中禁止使用 rpx，请改用 px/%');
    scanRegex(blk.text, blk.baseLine, /\bgap-(?:[xy]-)?\d+\b/g, 'no-gap-class', '禁止在动态类名中使用 .gap-*');
    scanRegex(blk.text, blk.baseLine, /\bsticky-top\b/g, 'no-sticky', '禁止在动态类名中使用 .sticky-top');
    scanRegex(blk.text, blk.baseLine, /\bplus\.[a-zA-Z_$]/g, 'no-plus-or-utsandroid', '蒸汽模式已移除 5+ Runtime，禁止调用 plus.*');
    scanRegex(blk.text, blk.baseLine, /\bUTSAndroid\b/g, 'no-plus-or-utsandroid', '蒸汽模式 JS/TS 层禁止直调 UTSAndroid，请下沉至 uni_modules/*/utssdk');
  }

  // 4) 条件编译宏检查（在原始注释中）
  scanRegex(condText, 1, /#if(?:n)?def\b[^\n]*\bAPP-PLUS\b/g, 'no-legacy-ifdef', 'uni-app x 未定义 APP-PLUS，请改用 APP / APP-ANDROID / APP-IOS');
  scanRegex(condText, 1, /#if(?:n)?def\b[^\n]*\bH5\b/g, 'no-legacy-ifdef', 'uni-app x 请使用 WEB 替代 H5 条件编译宏');

  issues.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return issues;
}

/** @param {string[]} inputPaths */
function collectFiles(inputPaths) {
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
  const asJson = args.includes('--json');
  const rawTargets = args.filter(a => !a.startsWith('--'));
  const targets = rawTargets.length > 0 ? rawTargets : [PROJECT_ROOT];
  const files = collectFiles(targets);

  const allIssues = [];
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const rel = relative(PROJECT_ROOT, file).replace(/\\/g, '/');
    allIssues.push(...checkUcssSource(raw, rel));
  }

  if (asJson) {
    console.log(JSON.stringify({ filesScanned: files.length, issueCount: allIssues.length, issues: allIssues }, null, 2));
  }
  else if (allIssues.length === 0) {
    console.log(`[check-ucss] ✓ 扫描 ${files.length} 个文件，未发现 UCSS / Vapor 违规项`);
  }
  else {
    for (const it of allIssues)
      console.error(`${it.file}:${it.line} [${it.rule}] ${it.message}\n  ${it.snippet}`);
    console.error(`\n[check-ucss] ✗ 共发现 ${allIssues.length} 处违规（扫描 ${files.length} 个文件）`);
  }

  process.exit(allIssues.length === 0 ? 0 : 1);
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli)
  main();
