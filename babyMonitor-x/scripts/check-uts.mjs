#!/usr/bin/env node
import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
/**
 * UTS 插件本地编译自查（uni-app x 蒸汽模式版，云端打包前的守门员）
 *
 * 为什么需要它：UTS 插件的编译错误只在**云端打包**时才暴露，一次排队约 20 分钟，
 * 而且云端日志只给 Kotlin 编译错误、不给编译 classpath —— 出错时只能靠猜。
 * 本脚本用 HBuilderX 自带的编译器（@dcloudio/uni-uts-v1 的 compile）和自带 kotlinc，
 * 在本机复现出一模一样的 Kotlin 与编译错误，秒级反馈。
 *
 * 与传统 uni-app 版的差异（源自 ../uniapp/scripts/check-uts.mjs）：
 * - 编译参数 `isX: true` + 环境变量 UNI_APP_X / UNI_APP_X_VAPOR / UNI_APP_X_DOM2
 * - classpath 改用 HBuilderX `getDefaultJar(3)`（libVapor，蒸汽模式运行时 jar），
 *   不再使用传统基座的 lib（dc.squareup.* 重打包库）
 * - 工程根目录即 UNI_INPUT_DIR（HBuilderX 根目录结构，无 src/）
 * - libVapor 不含 okhttp3/okio（uni-app x 基座运行时自带，但本地 kotlinc 看不到）：
 *   需要本地检查含 okhttp 的插件时，把与云基座同版本的 jar 放进
 *   `.uts-compile-libs/<pluginId>/`（目录已 gitignore，禁止提交）。uni-app x 内置依赖清单
 *   （HBuilderX 4.23+）为 com.squareup.okhttp3:okhttp:3.12.12 + okio:1.15.0（Java 版）：
 *   Response.code() 是方法；OkHttp 4.x 则是 Kotlin 属性 code。版本放错会本地假绿、云端失败
 *
 * 用法（在 babyMonitor-x/ 下）：
 *   node scripts/check-uts.mjs uts-wavrec
 *   node scripts/check-uts.mjs            # 不传则检查 uni_modules 下全部含 app-android 的插件
 *
 * 退出码：0 = 通过；1 = 有编译错误（可直接照报错改）；2 = 环境问题（找不到 HBuilderX 等）
 *
 * ⚠️ 准确度边界（务必理解，否则会误判既有插件）：
 *   本脚本复现的是「单文件 UTS → Kotlin → kotlinc」这一条主链路，对**不依赖 uni ExtAPI
 *   声明式类型**的插件（如 uts-wavrec）结果与云端一致 —— 它抓到的错误都是真的。
 *   但对引用了 `UniError` / `IUniError` / `@dcloudio/uni-app` ExtAPI 的插件
 *   （如 bin-bluetooth），真机构建会额外注入 ExtAPI 声明与组件上下文，本脚本缺这一层，
 *   会报出**假阳性**（典型：`unresolved reference 'UniError'`、`'errCode' overrides nothing`）。
 *
 *   因此：
 *   - 报错里有 `UniError`/`IUniError`/ExtAPI 相关 → 大概率假阳性，别去改那个插件；
 *   - 其余错误（okhttp 未解析、Number/Int 类型不符、catch 语法错等）→ 都是真错误；
 *   - 拿不准时，用 `--list-jars` 打印 classpath，`unzip -l <jar> | grep 类名` 直接查证。
 */
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const require = createRequire(import.meta.url);

/* ------------------------------ HBuilderX 定位 ------------------------------ */

const HX_CANDIDATES = [
  process.env.DSH_HBUILDERX_PATH,
  '/Applications/HBuilderX.app/Contents/HBuilderX',
  'C:/Program Files/HBuilderX',
  'C:/Program Files (x86)/HBuilderX',
  'D:/Program Files/HBuilderX',
  'D:/HBuilderX',
  path.join(os.homedir(), 'HBuilderX'),
].filter(Boolean);

function findHBuilderX() {
  for (const p of HX_CANDIDATES) {
    if (existsSync(path.join(p, 'plugins'))) {
      return p;
    }
  }
  return null;
}

const HX = findHBuilderX();
if (!HX) {
  console.error('✗ 找不到 HBuilderX。用环境变量 DSH_HBUILDERX_PATH 指定其 Contents/HBuilderX 目录。');
  process.exit(2);
}

const PLUGINS = path.join(HX, 'plugins');
process.env.UNI_HBUILDERX_PLUGINS = PLUGINS;

/** HBuilderX 自带的 adm-zip：跨平台解 aar 内 classes.jar（Windows cmd 无 unzip，GNU tar 不认 zip） */
let AdmZip = null;
try {
  AdmZip = createRequire(path.join(PLUGINS, 'uniapp-uts-v1/node_modules/@dcloudio/uni-uts-v1/package.json'))('adm-zip');
}
catch { /* 回退系统命令 */ }

// uni-app x 蒸汽模式环境标记（kotlin.compile 内按 isX/isDom2 选择编译输出与导入）
process.env.UNI_APP_X = 'true';
process.env.UNI_APP_X_VAPOR = 'true';
process.env.UNI_APP_X_DOM2 = 'true';

const UTS_KOTLIN = path.join(PLUGINS, 'uniapp-uts-v1/node_modules/@dcloudio/uni-uts-v1/dist/kotlin.js');
const RUNEXT_MAIN = path.join(PLUGINS, 'uniapp-runextension/out/main.js');

for (const [name, p] of [['uni-uts-v1', UTS_KOTLIN], ['uniapp-runextension', RUNEXT_MAIN]]) {
  if (!existsSync(p)) {
    console.error(`✗ HBuilderX 缺少 ${name}（缺 UTS 插件编译能力，请更新 HBuilderX）: ${p}`);
    process.exit(2);
  }
}

const kotlin = require(UTS_KOTLIN);
const runExt = require(RUNEXT_MAIN);

/* ------------------------------ kotlinc 定位 ------------------------------ */

const KOTLINC = path.join(PLUGINS, 'uniapp-runextension/kotlinc/bin/kotlinc');
if (!existsSync(KOTLINC) && !existsSync(`${KOTLINC}.bat`)) {
  console.error(`✗ 找不到 HBuilderX 自带 kotlinc: ${KOTLINC}`);
  process.exit(2);
}
/* kotlinc 发行包同时带无扩展名的 Linux shell 脚本和 .bat：Windows 上必须选 .bat
   （无扩展名脚本 execFileSync 直接 ENOENT，2026-12-02 实证） */
const kotlincPath = process.platform === 'win32'
  ? (existsSync(`${KOTLINC}.bat`) ? `${KOTLINC}.bat` : KOTLINC)
  : (existsSync(KOTLINC) ? KOTLINC : `${KOTLINC}.bat`);

/** uni-app x 蒸汽模式的默认 classpath（libVapor，getDefaultJar(3)） */
function defaultJars() {
  return runExt.getDefaultJar ? runExt.getDefaultJar(3) : [];
}

if (process.argv.includes('--list-jars')) {
  for (const j of defaultJars()) {
    console.log(j);
  }
  process.exit(0);
}

/* ------------------------------ 主流程 ------------------------------ */

const UNIAPP_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = UNIAPP_DIR; // uni-app x 工程根目录即 UNI_INPUT_DIR
const MODULES_DIR = path.join(UNIAPP_DIR, 'uni_modules');

function discoverPlugins() {
  if (!existsSync(MODULES_DIR)) {
    return [];
  }
  return readdirSync(MODULES_DIR).filter(id => existsSync(path.join(MODULES_DIR, id, 'utssdk/app-android/index.uts')));
}

const targets = process.argv.slice(2).filter(a => !a.startsWith('-'));
const plugins = targets.length > 0 ? targets : discoverPlugins();

if (plugins.length === 0) {
  console.error('✗ 没找到要检查的插件（uni_modules/*/utssdk/app-android/index.uts）');
  process.exit(2);
}

process.env.UNI_INPUT_DIR = SRC_DIR;
const OUT_ROOT = path.join(os.tmpdir(), 'uts-local-check-x');
process.env.UNI_OUTPUT_DIR = OUT_ROOT;

/** 是否依赖 uni-app x ExtAPI 声明层（UniError/IUniError 等）的插件：只有这类插件
 *  才应用本地假阳性过滤；纯原生自研插件的 Kotlin 报错绝不能被宽泛模式吞掉 */
function isExtApiPlugin(pluginId) {
  const root = path.join(MODULES_DIR, pluginId, 'utssdk');
  if (!existsSync(root))
    return false;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      }
      else if (ent.name.endsWith('.uts') || ent.name.endsWith('.d.ts')) {
        let src = '';
        try {
          src = readFileSync(full, 'utf8');
        }
        catch { /* 读取失败按非 ExtAPI 处理 */ }
        if (/\bI?UniError\b|from\s+['"]@dcloudio\/uni-app['"]/.test(src))
          return true;
      }
    }
  }
  return false;
}

/**
 * 插件级本地编译 classpath：本工程 .uts-compile-libs/<pluginId>/ 下的 .jar 与
 * .aar（aar 是 zip，自动抽出 classes.jar 缓存到 OUT_ROOT 的 aar-classes/ 下；
 * 源 aar 的 mtime 比缓存新时重抽，先删旧缓存再解压，避免复用旧版本）。用途：云端才有的第三方 Maven
 * 依赖（如 HMS push）本地 kotlinc 看不到，把对应 aar 丢进该目录即可本地复现
 * 云端编译。目录整体 gitignore；严禁改放插件 libs/——会与 config.json 远程
 * 依赖重复打包进基座（2026-12-03 方案-uts-keepalive独立进程 §3.3）。
 */
function pluginJars(pluginId) {
  const dir = path.join(UNIAPP_DIR, '.uts-compile-libs', pluginId);
  if (!existsSync(dir)) {
    return [];
  }
  const jars = [];
  for (const f of readdirSync(dir).sort()) {
    const full = path.join(dir, f);
    if (f.endsWith('.jar')) {
      jars.push(full);
    }
    else if (f.endsWith('.aar')) {
      // aar = zip：先验魔数（PK）——华为仓某些 artifact 直链会返回防爬 HTML
      const head = readFileSync(full).subarray(0, 2);
      if (head[0] !== 0x50 || head[1] !== 0x4B) {
        console.error(`   ⚠ ${f} 不是 zip/aar（疑似防爬 HTML），跳过——本地编译可能缺类`);
        continue;
      }
      const cacheDir = path.join(OUT_ROOT, 'aar-classes', pluginId);
      const dest = path.join(cacheDir, `${f.slice(0, -4)}.jar`);
      if (!existsSync(dest) || statSync(full).mtimeMs > statSync(dest).mtimeMs) {
        rmSync(dest, { force: true });
        mkdirSync(cacheDir, { recursive: true });
        if (AdmZip) {
          try {
            const entry = new AdmZip(full).getEntry('classes.jar');
            if (entry)
              writeFileSync(dest, entry.getData());
          }
          catch { /* 解压失败按缺失处理 */ }
        }
        else {
          const cmd = process.platform === 'win32'
            ? `tar -xOf "${full}" classes.jar > "${dest}"`
            : `unzip -p '${full}' classes.jar > '${dest}'`;
          try {
            execSync(cmd, { stdio: 'pipe' });
          }
          catch {
            // 解压失败（如 aar 内无 classes.jar）：清残留，下方按缺失处理
          }
        }
      }
      if (existsSync(dest) && readFileSync(dest).subarray(0, 2).toString() === 'PK') {
        jars.push(dest);
      }
      else {
        try {
          rmSync(dest, { force: true });
        }
        catch { /* ignore */ }
        console.error(`   ⚠ ${f} 内无 classes.jar，跳过——本地编译可能缺类`);
      }
    }
  }
  return jars;
}

let failed = 0;

for (const pluginId of plugins) {
  const entry = path.join(MODULES_DIR, pluginId, 'utssdk/app-android/index.uts');
  if (!existsSync(entry)) {
    console.error(`✗ ${pluginId}: 没有 utssdk/app-android/index.uts`);
    failed++;
    continue;
  }

  console.log(`\n=== ${pluginId} ===`);

  /* 每轮先清掉历史产物：OUT_ROOT 跨运行复用，旧 .kt/.jar 残留会让
     「未生成 Kotlin / 未产出 jar」绕过成功判据（历史文件被当成本轮产物） */
  const ktFile = path.join(OUT_ROOT, 'uni_modules', pluginId, 'utssdk/app-android/index.kt');
  const jarOut = path.join(OUT_ROOT, `${pluginId}.jar`);
  rmSync(ktFile, { force: true });
  rmSync(jarOut, { force: true });

  // 1) UTS → Kotlin（与云端同一套编译器）
  try {
    // 注意：这里刻意绕过 runKotlinDev，因为它会走 gradle 解析 config.json 的
    // dependencies（本机没配 gradle 会直接崩）。真正决定能否编译的是默认 classpath，
    // 直接调 compile() 得到的 .kt 与云端一致。
    const result = await kotlin.compile(entry, {
      inputDir: SRC_DIR,
      outputDir: OUT_ROOT,
      sourceMap: false,
      components: false,
      customElements: false,
      isX: true,
      isSingleThread: false,
      isPlugin: true,
      isModule: false,
      isExtApi: false,
      extApis: {},
      transform: false,
      uniModules: plugins,
    });
    if (!result) {
      console.error('   ✗ UTS 转译无输出');
      failed++;
      continue;
    }
    if (result.error) {
      console.error('   ✗ UTS 语法/转译错误:');
      console.error(String(result.error));
      failed++;
      continue;
    }
    if (!existsSync(ktFile)) {
      console.error(`   ✗ 未生成 Kotlin: ${ktFile}`);
      failed++;
      continue;
    }
    console.log('   ✓ UTS → Kotlin');
  }
  catch (e) {
    console.error(`   ✗ UTS 转译抛错: ${e?.message ?? e}`);
    failed++;
    continue;
  }

  // 2) kotlinc 编译（云端等价的默认 classpath + 插件级本地追加 jar）
  const extraJars = pluginJars(pluginId);
  if (extraJars.length > 0) {
    console.log(`   ℹ 本地追加 ${extraJars.length} 个 jar（.uts-compile-libs/${pluginId}/）`);
  }
  const cp = [...defaultJars(), ...extraJars].join(path.delimiter);
  // Windows 上 kotlinc.bat 必须经 shell 调起：较新版本 Node 对 .bat 直接
  // execFileSync 会抛 EINVAL，且 e.stdout/e.stderr 为空——旧逻辑落进
  // 「无 error 行 = 通过」分支造成假绿（2026-12-02 实证：uts-keepalive 曾被
  // 误判「编译通过」，实际 kotlinc 从未执行）。shell 模式下 Node 只做
  // args.join(' ')，含空格路径必须自行加引号。
  const isWin = process.platform === 'win32';
  const useShell = isWin && /\.(?:bat|cmd)$/i.test(kotlincPath);
  const quoteForShell = a => (useShell && /[\s"&|^]/.test(a) ? `"${a}"` : a);
  const kotlincArgs = [ktFile, '-cp', cp, '-d', jarOut, '-nowarn'];
  let out = '';
  let invoked = true;
  if (useShell) {
    const line = [kotlincPath, ...kotlincArgs].map(quoteForShell).join(' ');
    try {
      out = execSync(line, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    }
    catch (e) {
      invoked = false;
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      // 调用层故障（EINVAL/ENOENT 等）判别特征：e.code 存在且输出里没有任何
      // kotlinc 风格 error 行。必须硬判失败并打印 e.message，严禁假绿
      if (e.code != null && !/: error:/.test(out)) {
        console.error(`   ✗ kotlinc 调用失败（code=${e.code}，signal=${e.signal ?? '-'}）：${e.message}`);
        try {
          writeFileSync(path.join(OUT_ROOT, `${pluginId}.error.log`), `${e.message}\n${out}`);
          console.error(`   完整日志: ${path.join(OUT_ROOT, `${pluginId}.error.log`)}`);
        }
        catch { /* ignore */ }
        console.error(`   生成的 Kotlin 保留在: ${ktFile}`);
        failed++;
        continue;
      }
      // 有 error 行 = kotlinc 真跑了只是编译失败，走下方统一的 error 过滤
    }
  }
  else {
    try {
      execFileSync(kotlincPath, kotlincArgs, { stdio: 'pipe', encoding: 'utf8' });
    }
    catch (e) {
      invoked = false;
      out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
      if (e.code != null && !/: error:/.test(out)) {
        console.error(`   ✗ kotlinc 调用失败（code=${e.code}，signal=${e.signal ?? '-'}）：${e.message}`);
        failed++;
        continue;
      }
    }
  }

  // 过滤 warning，只留 error
  const allErrors = out.split('\n').filter(l => /: error:/.test(l));
  // 已知假阳性特征：这些符号/类型要靠真机构建的 ExtAPI 注入层才能解析，本脚本不具备。
  // 只对确实依赖 ExtAPI 声明层的插件（isExtApiPlugin，如 bin-bluetooth）生效；其余插件
  // 一行都不滤，确保真实错误（如 okhttp 未解析、Number/Int 不符、catch 语法错）不被吞掉。
  const EXTAPI_PATTERNS = /UniError|IUniError|errSubject|'errCode' overrides nothing|unresolved reference 'errMsg'|Resolver' was expected|UTSJSONObject', but|UTSJSONObject'\)|expected 'CharacteristicRef', actual 'UTSJSONObject'|Function2<|property must be initialized, be final, or be abstract/;
  const extApiPlugin = isExtApiPlugin(pluginId);
  const errors = extApiPlugin ? allErrors.filter(l => !EXTAPI_PATTERNS.test(l)) : allErrors;
  const suppressed = extApiPlugin ? allErrors.length - errors.length : 0;

  // 成功判据三重：调用未抛错 + 无真实 error 行 + jar 真的产出了。
  // jar 不存在 = 编译实际未完成，即使没有任何 error 行也不许判通过
  if (invoked && errors.length === 0 && existsSync(jarOut)) {
    console.log(`   ✓ Kotlin 编译通过${suppressed > 0 ? `（忽略 ${suppressed} 条 ExtAPI 假阳性，需云端最终确认）` : ''}，jar: ${jarOut}`);
    continue;
  }

  if (!invoked && allErrors.length === 0) {
    // 进程异常退出且一行 error 都没解析到：输出异常，禁止当通过处理
    console.error('   ✗ kotlinc 异常退出且未解析到任何 error 行——疑似调用层故障（shell/路径/权限），判定失败');
  }
  else if (invoked && errors.length === 0 && !existsSync(jarOut)) {
    console.error('   ✗ 无 error 行但 jar 未产出——编译实际未完成，判定失败');
  }
  else if (errors.length === 0) {
    // 全部是 ExtAPI 假阳性 —— 提示性通过（ExtAPI 插件本地无 jar 属预期，云端裁决）
    console.log(`   ✓ Kotlin 编译通过（忽略 ${suppressed} 条 ExtAPI 假阳性，需云端最终确认）`);
    continue;
  }
  else {
    console.error(`   ✗ Kotlin 编译失败（${errors.length} 处真实错误${suppressed ? `，另忽略 ${suppressed} 条 ExtAPI 假阳性` : ''}）：`);
    for (const l of errors.slice(0, 40)) {
      console.error(`     ${l.replace(OUT_ROOT, '<out>')}`);
    }
    if (errors.length > 40) {
      console.error(`     ...还有 ${errors.length - 40} 处`);
    }
  }

  const raw = path.join(OUT_ROOT, `${pluginId}.error.log`);
  try {
    writeFileSync(raw, out);
    console.error(`   完整日志: ${raw}`);
  }
  catch { /* ignore */ }
  console.error(`   生成的 Kotlin 保留在: ${ktFile}（可直接对照行号）`);
  failed++;
  continue;
}

console.log('');
if (failed > 0) {
  console.error(`✗ ${failed} 个插件未通过。修好再提交云端基座，别浪费 20 分钟排队。`);
  process.exit(1);
}
console.log('✓ 全部通过；可以提交云端打包（cli pack --iscustom true）。');
