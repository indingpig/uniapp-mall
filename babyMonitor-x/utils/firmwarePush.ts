/**
 * 局域网直推 OTA（备选升级通道）
 *
 * 背景（2026-12-05 真机实证，详见 arduino/baby_cry_detector/local_ota.h）：
 *   公网 wss 通道到板子的有效带宽仅 ~5.6KB/s（板子 lwIP TCP 窗口 5760 字节、
 *   单窗口/RTT≈1s），1.9MB 镜像要 5 分钟；板子 15s 断流判定频繁误判
 *   download_timeout，服务端又在字节写进内核缓冲时就判 rebooting，120s 后
 *   必然 reboot_timeout —— 公网 OTA 在这条链路上几乎不可用。
 *
 * 本通道（与设备同局域网时自动启用）：
 *   1. 手机走自己的好网络，把固件**分段 Range** 拉到本地，实时汇报
 *      已下载字节 / 速度（进度是真值，不是「请求已发出」的假象）
 *   2. 分 32KB 片 POST 到板子 /ota/begin → /ota/chunk × N → /ota/end，
 *      每片的 HTTP 200 就是板子**真的写进 flash** 的 ACK
 *   3. 板子侧 SHA-256 终检通过后翻槽重启，随后由可选回调确认新版本
 *
 * 为什么分片：uni.request 的大 body 进度只反映 JS 侧缓冲，TCP 发送缓冲会让
 * 手机早早报 100%；分片后进度与速度都贴真实落盘节奏，且失败可只重传该片。
 */

import type { ApiResponse } from '@/api/type';
import { CACHE_KEY } from '@/constants/cache';
import { familyTokenHeader, toApiBase } from '@/utils/family';
import { resolveApiBaseUrl } from '@/utils/server';

/** 单片大小：板子单次上限 64KB，取 32KB 兼顾吞吐与单次重试成本 */
const CHUNK_SIZE = 32 * 1024;

/** 拉取固件的分段大小（Range 窗口）。越小进度越细，但请求数越多 */
const RANGE_SIZE = 64 * 1024;

const PUSH_TIMEOUT_MS = 20_000;

export interface FirmwareManifest {
  version: string;
  size: number;
  sha256: string;
  notes?: string;
}

export interface PushProgress {
  /** 阶段：下载（手机拉固件）→ 推送（写板子 flash）→ 校验（板子终检+重启） */
  phase: 'download' | 'push' | 'verify';
  /** 该阶段已完成字节 */
  done: number;
  /** 该阶段总字节 */
  total: number;
  /** 实时速度（字节/秒），用于「下载速度」展示 */
  bytesPerSec: number;
}

export interface PushResult {
  ok: boolean;
  /** 失败时的板侧/本地错误码（直推失败不依赖服务端 otaState 补报） */
  error?: string;
}

type ProgressCb = (p: PushProgress) => void;

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

/** ArrayBuffer → hex（本机 sha256 自检后与 manifest 比对用） */
function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++)
    out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/** 取设备令牌（配网时写入板子 NVS 的同一把，owner 本机缓存） */
function deviceToken(): string {
  return String(uni.getStorageSync(CACHE_KEY.DEVICE_TOKEN) || '');
}

/** 统一 REST 基址格式：去首尾空白与尾斜杠，ws(s):// 自动转 http(s):// */
function normalizeApiBaseUrl(url: string): string {
  const trimmed = url.trim();
  const converted = /^wss?:\/\//i.test(trimmed) ? toApiBase(trimmed) : trimmed;
  return converted.replace(/\/+$/, '');
}

/**
 * 取设备令牌：本机缓存优先；`force` 为真时忽略缓存强制向服务端重取。
 *
 * 为什么需要这一步：设备令牌原本只由 owner 从服务器 `.env` 手抄进配网页，
 * **从未在本机配过网的手机根本没有这个键**（2026-12-05 真机实证：直推恒因
 * 「本机无设备令牌」被跳过）。owner 身份本身即设备所有权证据，凭 owner
 * token 让服务端下发即可（端点 ownerGuard 保护）。
 *
 * `force=true` 用于板子回 401 的场景（服务端轮换过令牌 / 本机缓存是旧值）：
 * 先清缓存再重取，否则会一直拿着失效令牌，而 401 又被当成「旧固件无端点」。
 *
 * @param force 忽略本机缓存强制重取
 * @param baseUrl 可选目标服务器地址（REST 基址或 ws(s) 地址均可）。不传时走
 *   `resolveApiBaseUrl()`（PAIRED_SERVER_URL || VITE_WS_URL）。指定地址不是当前
 *   默认服务器时，本机单一缓存键属于另一台服务器——既不读取也不写回，避免把
 *   旧服务器令牌误当成新服务器令牌返回，或把新服务器令牌污染进默认缓存。
 */
export async function ensureDeviceToken(force = false, baseUrl?: string): Promise<string> {
  const defaultBase = normalizeApiBaseUrl(resolveApiBaseUrl());
  const base = normalizeApiBaseUrl(baseUrl ?? resolveApiBaseUrl());
  // 仅「未指定 baseUrl」或「指定地址即默认服务器」时允许读写本机缓存
  const cacheAllowed = baseUrl === undefined || (base.length > 0 && base === defaultBase);
  if (force && cacheAllowed)
    uni.removeStorageSync(CACHE_KEY.DEVICE_TOKEN);
  if (cacheAllowed) {
    const cached = deviceToken();
    if (cached)
      return cached;
  }
  if (!base)
    return '';
  const fetched = await new Promise<string>((resolve) => {
    uni.request({
      url: `${base}/api/baby/device-token`,
      method: 'GET',
      timeout: 8000,
      header: { ...familyTokenHeader() },
      success: (res) => {
        const body = res.data as ApiResponse<{ token?: string }> | undefined;
        const t = res.statusCode === 200 ? (body?.data?.token || '') : '';
        resolve(typeof t === 'string' ? t : '');
      },
      fail: () => resolve(''),
    });
  });
  if (fetched && cacheAllowed)
    uni.setStorageSync(CACHE_KEY.DEVICE_TOKEN, fetched); // 下次不再请求
  return fetched;
}

/**
 * 拉取固件清单（含 sha256）：走设备详情的 firmwareUpdate 已带 version/size，
 * sha256 只在 manifest 里有 —— 直接问服务端要，避免 App 猜。
 * 注意必须带家人令牌：该端点是 ownerGuard 保护的（直连 uni.request 不走
 * request 拦截器，漏注入会 401 → 直推被跳过、静默回退公网通道）。
 */
export async function fetchFirmwareManifest(): Promise<FirmwareManifest | null> {
  const base = resolveApiBaseUrl();
  if (!base)
    return null;
  return new Promise((resolve) => {
    uni.request({
      url: `${base}/api/baby/ota/manifest`,
      method: 'GET',
      timeout: 8000,
      header: { ...familyTokenHeader() },
      success: (res) => {
        const body = res.data as ApiResponse<FirmwareManifest> | undefined;
        if (res.statusCode === 200 && body && body.data)
          resolve(body.data);
        else
          resolve(null);
      },
      fail: () => resolve(null),
    });
  });
}

/** 单段 Range 下载，返回该段字节（单次尝试，不重试） */
function downloadRangeOnce(url: string, token: string, start: number, end: number): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    uni.request({
      url,
      method: 'GET',
      responseType: 'arraybuffer',
      timeout: 30_000,
      header: {
        'Authorization': `Bearer ${token}`,
        'Range': `bytes=${start}-${end}`,
        'Accept-Encoding': 'identity',
      },
      success: (res) => {
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          reject(new Error(`range_http_${res.statusCode}`));
          return;
        }
        const data = res.data as ArrayBuffer;
        if (!data || typeof (data as ArrayBuffer).byteLength !== 'number') {
          reject(new Error('range_empty'));
          return;
        }
        resolve(data);
      },
      fail: err => reject(new Error(`range_fail:${err.errMsg}`)),
    });
  });
}

/**
 * 单段 Range 下载（带轻量重试）。
 * 分段下载的好处之一就是「失败只重来这一小段」——移动网络偶发丢包/CF 抖动
 * 在 64KB 粒度上一次重试基本就过了，整包重来成本高得多（1.9MB）。
 * 只重试网络类错误；4xx（鉴权/越界）重试无意义，直接上抛。
 */
async function downloadRange(
  url: string,
  token: string,
  start: number,
  end: number,
  isCancelled?: () => boolean,
): Promise<ArrayBuffer> {
  const MAX_TRIES = 3;
  let lastErr = '';
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    // 每轮重试前也查取消：用户已离页就别再白等 300/600ms 的退避
    if (isCancelled?.())
      throw new Error('cancelled');
    try {
      return await downloadRangeOnce(url, token, start, end);
    }
    catch (e) {
      lastErr = (e as Error).message || String(e);
      // 4xx 不重试：令牌错/范围非法，重试结果一样
      if (/range_http_4\d\d/.test(lastErr))
        throw e;
      if (attempt < MAX_TRIES) {
        console.warn(`[OTA] range ${start}-${end} 第 ${attempt} 次失败(${lastErr})，重试`);
        await sleep(300 * attempt);
      }
    }
  }
  throw new Error(lastErr || 'range_failed');
}

/**
 * 把固件拉成完整字节（分段 Range，带进度/速度回调）。
 * 返回完整镜像；任何一段失败即整次失败（调用方可重试）。
 *
 * @param manifest 固件清单（含 size/sha256）
 * @param onProgress 进度回调
 * @param isCancelled 取消判定。用户离开升级页后必须能中途停下：
 *   本函数跑完才会进入推送阶段，不检查取消就会出现「页面已销毁，后台却把
 *   1.9MB 下完并继续推给板子刷机」的离谱行为（板子会真的升上去）。
 */
export async function downloadFirmwareLocal(
  manifest: FirmwareManifest,
  onProgress: ProgressCb,
  isCancelled?: () => boolean,
): Promise<ArrayBuffer> {
  const base = resolveApiBaseUrl();
  if (!base)
    throw new Error('未配置服务器地址');
  const token = await ensureDeviceToken();
  if (!token)
    throw new Error('缺少设备令牌，请先完成配网');

  const url = `${base}/api/ota/firmware.bin`;
  const total = manifest.size;
  const whole = new Uint8Array(total);
  let done = 0;
  const beganAt = Date.now();

  while (done < total) {
    if (isCancelled?.())
      throw new Error('cancelled');
    const start = done;
    const end = Math.min(start + RANGE_SIZE, total) - 1;
    const buf = await downloadRange(url, token, start, end, isCancelled);
    const bytes = new Uint8Array(buf);
    if (bytes.length !== end - start + 1)
      throw new Error(`range_size_mismatch:${bytes.length}/${end - start + 1}`);
    whole.set(bytes, start);
    done += bytes.length;
    const elapsed = Math.max(1, Date.now() - beganAt);
    onProgress({
      phase: 'download',
      done,
      total,
      bytesPerSec: Math.round((done / elapsed) * 1000),
    });
  }

  // 返回前最后确认一次：已取消就别把镜像交出去（下一步会直接开始刷板子）
  if (isCancelled?.())
    throw new Error('cancelled');

  // 本机校验一次：手机下坏就没必要打扰板子（板子还会独立再校验一遍）
  // 注意 App 端**没有 Web Crypto**（crypto.subtle 不存在），sha256Hex 此时返回空串。
  // 空串必须视为「本机无校验能力」而跳过，不能当成「校验失败」——否则每次直推
  // 都会在下载完成后抛 local_sha256_mismatch，白跑一轮（2026-12-05 真机实证）。
  // 真正的安全门始终是板子侧的 SHA-256 终检（不通过就不翻槽）。
  const digest = await sha256Hex(whole.buffer.slice(0, total) as ArrayBuffer);
  if (digest && digest.toLowerCase() !== manifest.sha256.toLowerCase())
    throw new Error('local_sha256_mismatch');
  return whole.buffer.slice(0, total) as ArrayBuffer;
}

/** 用 Web Crypto（H5）或退化为跳过（App 端无 SubtleCrypto 时由板子终检兜底） */
async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest?: (alg: string, data: ArrayBuffer) => Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle?.digest)
    return ''; // App 端没有 Web Crypto：交给板子 SHA-256 终检（本来就有的安全门）
  const out = await subtle.digest('SHA-256', buf);
  return bufferToHex(out);
}

/** 板子 LAN 直推端点基址：「http://<设备IP>」 */
function deviceBaseUrl(deviceIp: string): string {
  return `http://${deviceIp}`;
}

/** 单次 POST（JSON 响应解析），板子侧统一返回 {ok,err} */
function postJson(
  url: string,
  header: Record<string, string>,
  body?: ArrayBuffer,
  timeoutMs = PUSH_TIMEOUT_MS,
): Promise<{ ok: boolean; err?: string; raw?: string }> {
  return new Promise((resolve, reject) => {
    uni.request({
      url,
      method: 'POST',
      timeout: timeoutMs,
      header,
      ...(body ? { data: body } : {}),
      success: (res) => {
        const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
        let parsed: { ok?: boolean; err?: string } = {};
        try {
          parsed = typeof res.data === 'string' ? JSON.parse(res.data) : (res.data as { ok?: boolean; err?: string }) || {};
        }
        catch {
          // 板子重启瞬间可能回不到合法 JSON —— 交给上层按状态码判定
        }
        resolve({ ok: res.statusCode === 200 && parsed.ok !== false, err: parsed.err, raw: text });
      },
      fail: err => reject(new Error(`push_fail:${err.errMsg}`)),
    });
  });
}

/**
 * 分片直推固件到板子（局域网）。
 * 调用前 App 已把镜像下到本地；这里只负责按顺序推 32KB 片。
 *
 * @param deviceIp 板子局域网 IP
 * @param manifest 固件清单
 * @param image 已下载到本机的完整镜像
 * @param onProgress 进度回调
 * @param isCancelled 取消判定（用户离页）。begin 之后被取消必须补发一次
 *   /ota/abort —— 否则板子会停在「备用槽已开、等分片」的 busy 态直到 45s
 *   空闲超时，期间直推入口一律 409。
 */
export async function pushFirmwareToDevice(
  deviceIp: string,
  manifest: FirmwareManifest,
  image: ArrayBuffer,
  onProgress: ProgressCb,
  isCancelled?: () => boolean,
): Promise<PushResult> {
  const token = await ensureDeviceToken();
  if (!token)
    return { ok: false, error: 'no_device_token' };
  const base = deviceBaseUrl(deviceIp);
  const auth = { 'X-Device-Token': token };

  // begin 之前就别开刷了（下载刚完就被取消的窗口）
  if (isCancelled?.())
    return { ok: false, error: 'cancelled' };

  /* 1) begin：板子在此释放内存（停推理/挂 WS）并开备用槽。
   * 网络异常也要尽力 abort：从板子视角 begin 可能已经生效（响应丢了而已），
   * 不补 abort 它会挂到会话空闲超时（本地 OTA 45s 兜底），期间直推入口一直 409。 */
  let begin: { ok: boolean; err?: string; raw?: string };
  try {
    begin = await postJson(`${base}/ota/begin`, {
      ...auth,
      'X-Fw-Version': manifest.version,
      'X-Fw-Size': String(manifest.size),
      'X-Fw-Sha256': manifest.sha256,
    });
  }
  catch (e) {
    const msg = (e as Error).message || String(e);
    console.warn('[OTA] begin 网络失败, 尝试补发 abort:', msg);
    await postJson(`${base}/ota/abort`, auth).catch(() => {});
    return { ok: false, error: `begin_net:${msg}`.slice(0, 48) };
  }
  if (!begin.ok)
    return { ok: false, error: begin.err || 'begin_failed' };

  // 2) 分片推送：每片等板子 ACK 再发下一片（进度 = 真实落盘进度）
  // 日志只打阶段摘要：逐片 console.warn 会刷爆 IDE 日志流（1.9MB/32KB ≈ 58 条），
  // 反而把真正有用的错误淹没
  const total = manifest.size;
  let offset = 0;
  const beganAt = Date.now();
  console.warn(`[OTA] 推送开始: ${total} 字节, 分片 ${Math.ceil(total / CHUNK_SIZE)} 个`);
  while (offset < total) {
    // 每片之前查取消：离页后不再继续发下一片（否则板子会被慢慢推完并自行刷机）
    if (isCancelled?.()) {
      await postJson(`${base}/ota/abort`, auth).catch(() => {});
      return { ok: false, error: 'cancelled' };
    }
    const end = Math.min(offset + CHUNK_SIZE, total);
    const slice = image.slice(offset, end);
    let res: { ok: boolean; err?: string; raw?: string };
    try {
      res = await postJson(
        `${base}/ota/chunk`,
        { ...auth, 'Content-Type': 'application/octet-stream', 'X-Chunk-Offset': String(offset) },
        slice,
      );
    }
    catch (e) {
      /* 网络层失败（超时/连接断）：带上真实进度返回，调用方据此判断是否已写一半。
       * 必须补发 abort —— 否则板子停在 busy 态，用户在 45s 内点「重试」会撞
       * 409（原实现只给 begin 的 catch 补了 abort，这里漏了）。 */
      const msg = (e as Error).message || String(e);
      console.warn('[OTA] chunk 网络失败 @', offset, msg);
      await postJson(`${base}/ota/abort`, auth).catch(() => {});
      return { ok: false, error: `chunk_net@${offset}:${msg}`.slice(0, 48) };
    }
    if (!res.ok) {
      // 失败即通知板子中止，别让它在备用槽里留着半个镜像
      await postJson(`${base}/ota/abort`, auth).catch(() => {});
      return { ok: false, error: res.err || 'chunk_failed' };
    }
    offset = end;
    const elapsed = Math.max(1, Date.now() - beganAt);
    onProgress({
      phase: 'push',
      done: offset,
      total,
      bytesPerSec: Math.round((offset / elapsed) * 1000),
    });
  }

  {
    const secs = Math.max(1, Date.now() - beganAt) / 1000;
    console.warn(`[OTA] 推送完成: ${total} 字节, ${secs.toFixed(1)}s, ${Math.round(total / secs / 1024)} KB/s`);
  }
  // end 之前查取消：此时镜像已全推完，取消意味着用户主动放弃翻槽
  if (isCancelled?.()) {
    await postJson(`${base}/ota/abort`, auth).catch(() => {});
    return { ok: false, error: 'cancelled' };
  }
  onProgress({ phase: 'verify', done: total, total, bytesPerSec: 0 });

  // 3) end：板子做 SHA-256 终检并翻槽（成功路径会直接 ESP.restart()，
  //    这一请求的响应可能因重启丢失 —— 按「无明确失败即视为已受理」处理，
  //    真正的成功判据是随后 /device 上报的 fwVersion 变为目标版本）
  // 超时给足 60s：板子要软算 1.9MB 的 SHA-256（实测数百 ms~数秒）再翻槽重启，
  // 20s 在低电/大文件时偏紧；接不到响应也不算失败（见上）
  try {
    console.warn('[OTA] push end (校验+翻槽)');
    const end2 = await postJson(`${base}/ota/end`, auth, undefined, 60_000);
    if (!end2.ok && end2.err) {
      console.warn('[OTA] end 返回失败:', end2.err);
      return { ok: false, error: end2.err };
    }
  }
  catch (e) {
    // 板子重启导致的连接中断属预期：不判失败，交给版本确认环节
    console.warn('[OTA] end 连接中断（预期，板子重启中）:', (e as Error).message);
  }
  return { ok: true };
}

/**
 * 等设备重启后上报目标版本（新固件回连 wss 后 server 才有新 fwVersion）。
 *
 * @param targetVersion 期望达到的版本号
 * @param fetchFwVersion 取当前设备版本的方法
 * @param timeoutMs 最长等待毫秒数
 * @param isCancelled 取消判定。本函数最长要轮询 3 分钟，用户若已离页/页面已
 *   卸载，必须能立刻结束——否则会在后台空跑三分钟（还会持续打服务端接口）。
 */
export async function waitForVersion(
  targetVersion: string,
  fetchFwVersion: () => Promise<string>,
  timeoutMs = 180_000,
  isCancelled?: () => boolean,
): Promise<boolean> {
  const beganAt = Date.now();
  // 先给板子一点重启时间，避免立刻拿旧值
  await sleep(4000);
  if (isCancelled?.())
    return false;
  while (Date.now() - beganAt < timeoutMs) {
    if (isCancelled?.())
      return false;
    try {
      const fw = await fetchFwVersion();
      if (fw === targetVersion)
        return true;
    }
    catch {
      // 板子重启中接口不可达属正常，继续等
    }
    await sleep(3000);
  }
  return false;
}

/** 探测设备是否可达（用于「同局域网」判定与直推前置检查） */
/**
 * 探测设备 LAN 口是否可达（「同局域网 + 采集服务在跑」）。
 *
 * 判据是**拿到任何 HTTP 状态码**，而不是 200：
 *   - 200 → 板子 ≥1.0.6，带 /ota/* 端点，可直接直推
 *   - 404 → 板子 <1.0.6，采集服务活着但**没有直推端点**
 * 两种都是「设备可达」，调用方据状态码决定是直推还是回退——
 * 若只认 200，旧固件会被误判成「不可达」，白跑一趟且提示误导
 * （2026-12-05 真机实证：板子 1.0.5 时恒显示「直推跳过: 设备不可达」，
 * 实际是 404，网络完全正常）。
 *
 * @returns 'ok' 可直推 / 'no_endpoint' 旧固件无端点 / 'unreachable' 真不可达
 */
export async function probeDevice(
  deviceIp: string,
  token: string,
): Promise<'ok' | 'unauthorized' | 'no_endpoint' | 'unreachable'> {
  if (!deviceIp || !token)
    return 'unreachable';
  try {
    const code = await new Promise<number>((resolve, reject) => {
      uni.request({
        url: `${deviceBaseUrl(deviceIp)}/ota/state`,
        method: 'GET',
        timeout: 3000,
        header: { 'X-Device-Token': token },
        success: r => resolve(r.statusCode),
        fail: e => reject(e),
      });
    });
    if (code === 200)
      return 'ok';
    /* 401 与 404 必须分开：两者含义完全不同，混在一起会让「令牌过期」被
     * 误报成「固件太旧没有端点」，然后引导用户去升级固件（方向完全错）。
     *   401 → 板子有端点，但令牌不匹配（本机缓存过期/轮换过）
     *   404 → 板子固件 <1.0.6，确实没有 /ota/* 端点 */
    if (code === 401)
      return 'unauthorized';
    if (code === 404)
      return 'no_endpoint';
    return 'unreachable';
  }
  catch {
    return 'unreachable';
  }
}

/**
 * 尽力通知板子中止当前直推会话（幂等；板子无会话时回 200 空操作）。
 * 用在「用户离开升级页 / 页面卸载」的收尾：本页 JS 循环一断，板子就收不到
 * 后续分片了，主动 abort 比等它 45s 空闲超时体面得多。
 * 吞掉所有错误：这是收尾动作，失败也不该影响页面销毁。
 */
export async function abortLocalPush(deviceIp: string): Promise<void> {
  if (!deviceIp)
    return;
  const token = deviceToken();
  if (!token)
    return;
  try {
    await postJson(`${deviceBaseUrl(deviceIp)}/ota/abort`, { 'X-Device-Token': token });
  }
  catch {
    // 板子可能已在重启/断网：忽略
  }
}
