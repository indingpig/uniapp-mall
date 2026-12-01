#!/usr/bin/env node
/* ================================================================== */
/*  一键 OTA 发版脚本（方案-OTA远程固件升级施工计划.md 阶段 3.2）         */
/*  开发机编译生产固件 → 原子上传 server/firmware/ → 设备端可拉取升级     */
/*                                                                     */
/*  用法:                                                               */
/*    node scripts/publish-firmware.mjs --version 1.0.2 --notes "说明"   */
/*    node scripts/publish-firmware.mjs --version 1.0.3 --dry-run        */
/*                                                                     */
/*  零三方依赖：编译用 PlatformIO（自动探测 Mac/WSL/Windows 的 pio），    */
/*  上传用系统 ssh/scp。发布目标读仓库根 .ota-publish.env（已 gitignore， */
/*  占位模板见 .ota-publish.env.example），严禁把真实地址写进本文件。     */
/*                                                                     */
/*  安全红线（AGENTS.md）：本脚本不携带任何凭据；原子 mv 保证设备永远不会 */
/*  读到写了一半的固件或悬空 manifest。                                  */
/* ================================================================== */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = join(ROOT, '.ota-publish.env');
const ENV_EXAMPLE = join(ROOT, '.ota-publish.env.example');
const BIN_MAX = 3 * 1024 * 1024;   // app0/app1 槽上限
const MAGIC_ESP_IMAGE = 0xE9;

/* ---------------- 参数 ---------------- */

function parseArgs(argv) {
  const args = { version: '', notes: '', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--version') args.version = argv[++i] ?? '';
    else if (argv[i] === '--notes') args.notes = argv[++i] ?? '';
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('用法: node scripts/publish-firmware.mjs --version 1.0.2 [--notes "说明"] [--dry-run]');
  process.exit(0);
}
if (!/^\d+\.\d+\.\d+$/.test(args.version)) {
  console.error('❌ --version 必须是 x.y.z 语义化版本');
  process.exit(1);
}

/* ---------------- pio 探测 ---------------- */

function findPio() {
  const candidates = [
    join(homedir(), '.platformio/penv/bin/pio'),                 // macOS / WSL / Linux
    join(homedir(), '.platformio/penv/Scripts/pio.exe'),         // Windows
    'pio',                                                       // PATH 兜底
  ];
  for (const c of candidates) {
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 20_000, shell: !c.includes('/') && !c.includes('\\') });
      if (r.status === 0) return c;
    } catch {
      // 尝试下一个
    }
  }
  console.error('❌ 未找到 pio（PlatformIO CLI）。请确认已安装：~/.platformio/penv/bin/pio');
  process.exit(1);
}

/* ---------------- 编译 ---------------- */

console.log(`[1/4] 编译生产固件 (baby_cry_detector_prod, FW_VERSION=${args.version})...`);
// 版本注入经 [firmware] version 自定义段 + 插值（platformio.ini）：脚本写
// platformio_override_publish.ini 覆盖 version（gitignore 已覆盖 override 通配），
// 构建后删除。绝不用 PLATFORMIO_BUILD_FLAGS 追加 -D——PlatformIO 解析该变量会
// 吃掉引号，FW_VERSION 退化成非法数字字面量（2026-12-01 实测）；也不 sed 主
// ini——改文件/revert 有竞态（同日踩坑）
const OVERRIDE_FILE = join(ROOT, 'platformio_override_publish.ini');
const pio = findPio();
writeFileSync(OVERRIDE_FILE, `[firmware]\nversion = ${args.version}\n`);
let buildOk = false;
try {
  const build = spawnSync(pio, ['run', '-e', 'baby_cry_detector_prod'], {
    cwd: ROOT, stdio: 'inherit',
  });
  buildOk = build.status === 0;
  if (!buildOk) {
    console.error('❌ 固件编译失败');
  }
} finally {
  // 审查 P1: 编译成败都要清掉发布覆盖文件, 不给下次本地构建留脏注入
  try {
    rmSync(OVERRIDE_FILE, { force: true });
  } catch {
    // 清理失败无害（已 gitignore）
  }
}
if (!buildOk) {
  process.exit(1);
}
const binPath = join(ROOT, '.pio/build/baby_cry_detector_prod/firmware.bin');
const bin = readFileSync(binPath);

/* ---------------- 校验与 manifest ---------------- */

console.log('[2/4] 校验镜像并生成 manifest...');
if (bin.length === 0 || bin.length > BIN_MAX) {
  console.error(`❌ 镜像大小 ${bin.length} 超界（1B ~ ${BIN_MAX}）`);
  process.exit(1);
}
if (bin[0] !== MAGIC_ESP_IMAGE) {
  console.error(`❌ 镜像魔数不符: 首字节 0x${bin[0].toString(16)} (期望 0xE9)，疑似产物损坏`);
  process.exit(1);
}
const sha256 = createHash('sha256').update(bin).digest('hex');
const manifest = {
  version: args.version,
  file: `baby_cry_detector-${args.version}.bin`,
  size: bin.length,
  sha256,
  notes: args.notes,
  publishedAt: Date.now(),
};
console.log(`     version=${manifest.version} size=${manifest.size} sha256=${sha256.slice(0, 16)}...`);

const outDir = join(ROOT, 'server/firmware');
mkdirSync(outDir, { recursive: true });
const binTmp = join(outDir, `${manifest.file}.tmp`);
const manifestTmp = join(outDir, 'manifest.json.tmp');
writeFileSync(binTmp, bin);
writeFileSync(manifestTmp, JSON.stringify(manifest, null, 2));

if (args.dryRun) {
  console.log('[dry-run] 停止：产物与 manifest 已生成在 server/firmware/（含 .tmp 后缀），自行改名即可本地联调');
  console.log(`[dry-run] 手动联调: mv ${binTmp} ${join(outDir, manifest.file)} && mv ${manifestTmp} ${join(outDir, 'manifest.json')}`);
  process.exit(0);
}

/* ---------------- 发布目标 ---------------- */

console.log('[3/4] 读取发布目标 (.ota-publish.env)...');
if (!existsSync(ENV_FILE)) {
  console.error(`❌ 缺少 ${ENV_FILE}`);
  console.error(`   请复制模板填写真实目标: cp ${ENV_EXAMPLE} ${ENV_FILE}`);
  process.exit(1);
}
const cfg = {};
for (const line of readFileSync(ENV_FILE, 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) cfg[m[1]] = m[2];
}
const { OTA_SSH_HOST, OTA_SSH_USER, OTA_SSH_PORT, OTA_REMOTE_DIR } = cfg;
if (!OTA_SSH_HOST || !OTA_REMOTE_DIR) {
  console.error('❌ .ota-publish.env 缺少 OTA_SSH_HOST 或 OTA_REMOTE_DIR');
  process.exit(1);
}
const scpDest = `${OTA_SSH_USER ? `${OTA_SSH_USER}@` : ''}${OTA_SSH_HOST}`;
// 端口参数大小写有别 (审查 P1): ssh 用小写 -p, scp 用大写 -P——此前混用导致
// 自定义端口的发布目标连接失败
const sshPortArgs = OTA_SSH_PORT ? ['-p', OTA_SSH_PORT] : [];
const scpPortArgs = OTA_SSH_PORT ? ['-P', OTA_SSH_PORT] : [];
const remotePath = (name) => `${OTA_REMOTE_DIR}/${name}`;

function run(cmd, cmdArgs, label) {
  console.log(`     $ ${label}`);
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`❌ ${label} 失败 (exit=${r.status})`);
    process.exit(1);
  }
}

/* ---------------- 原子上传 ---------------- */

console.log('[4/4] 原子上传（先 tmp 后 mv，设备永读不到半成品）...');
run('ssh', [...sshPortArgs, scpDest, `mkdir -p '${OTA_REMOTE_DIR}'`], 'ssh mkdir -p');
run('scp', [...scpPortArgs, binTmp, `${scpDest}:${remotePath(`${manifest.file}.tmp`)}`], 'scp 固件.tmp');
run('ssh', [...sshPortArgs, scpDest, `mv '${remotePath(`${manifest.file}.tmp`)}' '${remotePath(manifest.file)}'`], 'ssh mv 固件');
run('scp', [...scpPortArgs, manifestTmp, `${scpDest}:${remotePath('manifest.json.tmp')}`], 'scp manifest.tmp');
run('ssh', [...sshPortArgs, scpDest, `mv '${remotePath('manifest.json.tmp')}' '${remotePath('manifest.json')}'`], 'ssh mv manifest');
// 服务端以专用（非 root）用户跑 Node 时需要可读，按实际部署布局调整用户名
run('ssh', [...sshPortArgs, scpDest, `chown -R babycry:babycry '${OTA_REMOTE_DIR}' 2>/dev/null; true`], 'ssh chown (尽力)');

console.log('');
console.log(`✅ 发版完成: v${args.version} 已发布到 ${scpDest}:${OTA_REMOTE_DIR}`);
console.log('   设备端: 所有者在 App 设备详情页点「立即更新」即开始 OTA');
console.log(`   回滚预案: 把上一版本 bin 的 manifest 重新发布（设备双槽保底，不会变砖）`);
