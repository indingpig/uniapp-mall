/* ================================================================== */
/*  OTA 固件托管与升级状态机 */
/*                                                                     */
/*  职责：                                                              */
/*   1. manifest.json 严格校验 + 按 mtime 缓存（发版脚本原子 mv 后无需    */
/*      重启 Node 即生效）                                              */
/*   2. 语义化版本比对（getAvailableUpdate）                             */
/*   3. 升级运行态状态机：triggered → downloading → rebooting →          */
/*      done | failed；带 15s 设备无响应 / 120s 重启超时两道兜底          */
/*                                                                     */
/*  进度广播不直接 import ws/handler（避免环），由 index.js 装配时经      */
/*  setProgressNotifier() 注入回调。                                    */
/* ================================================================== */

import { statSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError } from './errors.js';

/** 固件目录（发布脚本 scp 原子 mv 的落点）。env 仅测试隔离用 */
export const FIRMWARE_DIR = process.env.FIRMWARE_DIR
  || join(dirname(fileURLToPath(import.meta.url)), '../../firmware');

const MAX_FIRMWARE_SIZE = 3 * 1024 * 1024;   // app0/app1 槽上限 0x300000
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const MANIFEST_FILE_RE = /^[a-zA-Z0-9._-]+\.bin$/;   // 单层文件名，杜绝路径穿越
const SHA256_RE = /^[0-9a-f]{64}$/;

/** 超时兜底（env 可覆盖，供契约测试用小值） */
const DEVICE_RESPONSE_TIMEOUT_MS = Number(process.env.OTA_DEVICE_RESPONSE_TIMEOUT_MS) || 15_000;
const REBOOT_TIMEOUT_MS = Number(process.env.OTA_REBOOT_TIMEOUT_MS) || 120_000;

/** 进度广播节流：每增 ≥5% 或间隔 ≥500ms 才推一帧，防刷爆 WS */
const PROGRESS_PERCENT_STEP = 5;
const PROGRESS_MIN_INTERVAL_MS = 500;

/* ---------------- manifest 校验与缓存 ---------------- */

let manifestCache = null;   // { manifest, cacheKey }

/** 字段级校验（不碰磁盘）：任何不合法都抛 OTA_MANIFEST_INVALID。
 *  file 的单层名校验必须在 statSync 之前——路径穿越无论目标是否存在，
 *  都要得到同一个业务码，而非裸 ENOENT */
function validateManifestFields(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new ApiError(500, 'manifest.json 内容不是对象', 'OTA_MANIFEST_INVALID');
  }
  const { version, file, size, sha256, notes, publishedAt } = raw;
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    throw new ApiError(500, 'manifest.version 必须是 x.y.z 语义化版本', 'OTA_MANIFEST_INVALID');
  }
  if (typeof file !== 'string' || !MANIFEST_FILE_RE.test(file)) {
    throw new ApiError(500, 'manifest.file 必须是单层 .bin 文件名（禁止路径穿越）', 'OTA_MANIFEST_INVALID');
  }
  if (!Number.isInteger(size) || size <= 0 || size > MAX_FIRMWARE_SIZE) {
    throw new ApiError(500, `manifest.size 必须是 1~${MAX_FIRMWARE_SIZE} 的整数`, 'OTA_MANIFEST_INVALID');
  }
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    throw new ApiError(500, 'manifest.sha256 必须是 64 位小写十六进制', 'OTA_MANIFEST_INVALID');
  }
  return {
    version,
    file,
    size,
    sha256,
    notes: typeof notes === 'string' ? notes.slice(0, 200) : '',
    publishedAt: Number.isFinite(publishedAt) ? publishedAt : 0,
  };
}

/**
 * 读取当前固件清单。以 manifest.json + .bin 的 mtime 做缓存键：
 * 发布脚本 scp 原子 mv 后 mtime 变化即自动刷新，发版无需重启 Node。
 *
 * 校验失败（字段非法/文件缺失/大小不符）一律**安全降级为 null 并 console.warn
 * 暴露原因**——绝不上抛：2026-12-01 篡改验收实测，发版半成品若让 getManifest
 * 抛错，/device 等只读接口会跟着 500，App 设备页直接瘫掉。「无可用固件」
 * 才是读取路径的安全姿态；下载路由对 null 同样 404，不会流出坏镜像。
 * 负缓存按 cacheKey 记住校验失败，防无效 manifest 反复刷警告日志。
 *
 * @returns {object|null} 未发过版或 manifest 无效时返回 null
 */
export function getManifest() {
  const manifestPath = join(FIRMWARE_DIR, 'manifest.json');
  let raw;
  let manifestStat;
  try {
    raw = readFileSync(manifestPath, 'utf8');
    manifestStat = statSync(manifestPath);
  } catch {
    manifestCache = null;
    return null;   // 未部署固件：正常业务态（trigger 返回 404），不是错误
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[OtaStore] manifest.json 不是合法 JSON，视为未部署固件');
    manifestCache = null;
    return null;
  }
  const cacheKey = `${manifestStat.mtimeMs}:${manifestStat.size}`;
  if (manifestCache && manifestCache.cacheKey === cacheKey) {
    return manifestCache.manifest;   // 命中（含校验失败的负缓存）
  }
  try {
    const fields = validateManifestFields(parsed);
    // .bin 的 stat 每次重读：防止 manifest 未变但 bin 被换（虽然发版脚本会一起换）；
    // size 与磁盘实际不一致在此兜底拦截（发版半成品）
    const binStat = statSync(join(FIRMWARE_DIR, fields.file));
    if (binStat.size !== fields.size) {
      throw new ApiError(500, 'manifest.size 与磁盘文件实际大小不一致', 'OTA_MANIFEST_INVALID');
    }
    manifestCache = { cacheKey, manifest: fields };
    return fields;
  } catch (err) {
    console.warn(`[OtaStore] manifest 无效（视为未部署固件）: ${err.message}`);
    manifestCache = { cacheKey, manifest: null };
    return null;
  }
}

/* ---------------- 语义化版本比对 ---------------- */

/** a > b → 1，a < b → -1，相等 → 0；格式非法抛错（调用方保证入参格式） */
export function compareSemver(a, b) {
  if (!SEMVER_RE.test(a) || !SEMVER_RE.test(b)) {
    throw new ApiError(500, '版本号格式非法', 'OTA_VERSION_INVALID');
  }
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/**
 * 设备当前版本是否有可用更新。
 * 旧固件（fwVersion 空/非法）→ null，不误报更新条（方案 §3.2 约束）
 */
export function getAvailableUpdate(currentVersion) {
  const manifest = getManifest();
  if (!manifest || !currentVersion || !SEMVER_RE.test(currentVersion)) {
    return null;
  }
  return compareSemver(manifest.version, currentVersion) > 0 ? manifest : null;
}

/* ---------------- 升级运行态状态机 ---------------- */

/** state: idle → triggered → downloading → rebooting → done|failed */
const state = {
  state: 'idle',
  targetVersion: null,
  percent: 0,
  error: null,
  updatedAt: 0,
};
let deviceResponseTimer = null;
let rebootTimer = null;
let notifyFn = null;
let lastPublishedPercent = -1;
let lastPublishedAt = 0;

/** index.js 装配时注入进度广播回调（ws/handler 的 notifyOtaProgress） */
export function setProgressNotifier(fn) {
  notifyFn = fn;
}

function publish() {
  notifyFn?.(publicState());
}

function publicState() {
  return {
    state: state.state,
    version: state.targetVersion,
    percent: state.percent,
    error: state.error,
  };
}

function setState(patch) {
  Object.assign(state, patch, { updatedAt: Date.now() });
}

function clearTimers() {
  if (deviceResponseTimer) {
    clearTimeout(deviceResponseTimer);
    deviceResponseTimer = null;
  }
  if (rebootTimer) {
    clearTimeout(rebootTimer);
    rebootTimer = null;
  }
}

/** 是否升级进行中（trigger/下载路由据此防重入） */
export function isBusy() {
  return state.state === 'triggered' || state.state === 'downloading' || state.state === 'rebooting';
}

/** 当前运行态快照（GET /device 与 WS init 帧用） */
export function getOtaState() {
  return {
    state: state.state,
    targetVersion: state.targetVersion,
    percent: state.percent,
    error: state.error,
    updatedAt: state.updatedAt,
  };
}

/**
 * owner 触发升级（trigger 路由完成在线/版本检查后调用）：
 * 进入 triggered 态并启动 15s 设备响应看门狗（首次下载进度到达即解除）
 */
export function markTriggered(manifest) {
  clearTimers();
  setState({
    state: 'triggered',
    targetVersion: manifest.version,
    percent: 0,
    error: null,
  });
  lastPublishedPercent = -1;
  lastPublishedAt = 0;
  publish();
  deviceResponseTimer = setTimeout(() => {
    deviceResponseTimer = null;
    markFailed('device_no_response');
  }, DEVICE_RESPONSE_TIMEOUT_MS);
}

/**
 * 下载流进度回调（ota.js 路由按 chunk 调用）。首次调用视为设备已开始
 * 下载（解除 15s 看门狗）；内部按 5%/500ms 节流对外发布
 */
export function updateDownloadProgress(bytesSent, totalBytes) {
  if (state.state !== 'triggered' && state.state !== 'downloading') {
    return;   // 非升级中（done/failed/idle 后的重放请求）一律忽略
  }
  if (deviceResponseTimer) {
    clearTimeout(deviceResponseTimer);
    deviceResponseTimer = null;
  }
  const percent = totalBytes > 0 ? Math.min(100, Math.floor((bytesSent / totalBytes) * 100)) : 0;
  setState({ state: 'downloading', percent });
  const now = Date.now();
  if (percent - lastPublishedPercent >= PROGRESS_PERCENT_STEP || now - lastPublishedAt >= PROGRESS_MIN_INTERVAL_MS) {
    lastPublishedPercent = percent;
    lastPublishedAt = now;
    publish();
  }
}

/** 下载流完整发出（字节数对齐）→ rebooting，启动 120s 重启看门狗 */
export function markRebooting() {
  if (!isBusy()) return;
  clearTimers();
  setState({ state: 'rebooting', percent: 100 });
  publish();
  rebootTimer = setTimeout(() => {
    rebootTimer = null;
    markFailed('reboot_timeout');
  }, REBOOT_TIMEOUT_MS);
}

/** 下载流中途夭折（客户端断开/读流错误）→ 直接 failed，不等看门狗 */
export function markDownloadAborted() {
  if (state.state !== 'downloading' && state.state !== 'triggered') return;
  markFailed('download_aborted');
}

/**
 * 设备建连上报 fwVersion（ws/handler deviceInfo 挂点）。
 * 升级中设备以目标版本重连 = 升级成功（done）；服务器进程重启导致状态机
 * 归零的场景不在此对账——设备最终版本以 /device 的 firmwareUpdate=null
 * 自然收敛（App 更新条消失），避免「恰为最新版」的常规重连误报 done
 */
export function onDeviceConnected(fwVersion) {
  if (!fwVersion) return;
  /* 设备上报版本 >= 记录里的目标版本 → 那轮目标已达成。
   *
   * 分两种语义处理（不能一律广播 done）：
   *   1) 状态机正在跑（triggered/downloading/rebooting）→ 这就是「升级成功」，
   *      收敛 done 并广播，App 据此翻成功页。
   *   2) 非进行中（停在历史 failed/done，典型的局域网直推场景：直推根本不经过
   *      本状态机）→ **静默复位回 idle**，清掉 targetVersion/error/percent。
   *      这里绝不能广播 done：done 会带着 state.targetVersion（旧目标版本号）
   *      发出去，App 会显示「升级成功 → 那个早就过时的版本」，是伪造事实。
   *
   * 不做这个兜底的后果（2026-12-05 实测）：target 1.0.7 的 reboot_timeout
   * 会一直挂着，而板子已被直推升到 1.0.10，App 轮询读到陈旧 failed 就误报
   * 「升级未能完成」——设备明明好好的。 */
  const reached = state.targetVersion
    && SEMVER_RE.test(fwVersion)
    && SEMVER_RE.test(state.targetVersion)
    && compareSemver(fwVersion, state.targetVersion) >= 0;
  if (!reached) {
    // 设备带旧版本重连（下载失败自恢复路径）：交给 otaStatus 上报或超时兜底
    return;
  }

  clearTimers();
  if (isBusy()) {
    setState({ state: 'done', percent: 100, error: null });
    publish();
    return;
  }

  // 陈旧终态：静默复位，不广播 done（详见上方注释第 2 点）
  if (state.state !== 'idle') {
    setState({ state: 'idle', targetVersion: null, percent: 0, error: null });
    publish();
  }
}

/** 设备失败上报（otaStatus 帧）。ok:true 的成功上报不依赖此路径（以建连版本为准） */
export function onDeviceOtaStatus(payload) {
  if (!isBusy()) return;
  if (payload && payload.ok === false) {
    markFailed(typeof payload.error === 'string' && payload.error ? payload.error.slice(0, 64) : 'device_reported_failure');
  }
}

function markFailed(error) {
  clearTimers();
  setState({ state: 'failed', error });
  publish();
}
