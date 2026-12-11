/* ================================================================== */
/*  调试引擎（开发自测 Web 调试台的核心编排）                            */
/*                                                                     */
/*  职责（方案 §4.2）：统一管理调试态生命周期，避免多定时器互殴——        */
/*    - Override 冲突锁：任一调试操控开启接管，屏蔽真实 ESP32 audio 帧   */
/*      干扰；到期/手动释放后恢复指定态（恢复动作不算真实测量）         */
/*    - 模拟在线态期间 500ms 心跳：维持 volume 帧广播 + 刷新            */
/*      detector.lastDataTime，防 15s 离线看门狗误判                    */
/*    - 调试序号 seq：随 debug 字段下发到 App（通知显示 [调试 #N]）      */
/*    - 连发压测队列 / 延迟触发                                        */
/*    - 调试事件总线：最近 100 条结构化事件，SSE 实时推送调试台          */
/*                                                                     */
/*  依赖注入：本模块不 import ws/handler（避免循环依赖），广播回调由     */
/*  index.js 注入；notify/detector 为既有单向依赖。                     */
/* ================================================================== */

import { STATUS } from './detector.js';
import { setOfflineConfirmOverride } from './notify.js';

/** 模拟在线态期间的心跳周期（与真实设备上报节奏一致，500ms 一帧） */
const HEARTBEAT_MS = 500;
/** 调试来源标记：随 statusChange 透传，状态段记录器据此拒绝写入真实历史 */
const STATUS_DEBUG_ORIGIN = 'debug';
/** 事件总线容量：调试台只看最近发生的事 */
const MAX_EVENTS = 100;

let detector = null;
let dataStore = null;
/** 状态段记录器：接管开始/显式 recordHistory 时与之交互（历史库隔离的真值点） */
let statusRecorder = null;
/** 注入的广播回调（ws/handler.js 提供） */
let volumeBroadcaster = null;
let listenBroadcaster = null;

let seq = 0;
/** Override 锁：null = 无接管；否则 { reason, startedAt, expiresAt, restoreStatus, rms } */
let override = null;
/** 所有未决 setTimeout/setInterval，释放接管时统一清空 */
let timers = [];
let heartbeatTimer = null;

/* ------------------------- 调试事件总线 ------------------------- */

const recentEvents = [];
const subscribers = new Set();

/** 记录一条调试事件：入最近队列 + 推给所有 SSE 订阅者。detail 需已脱敏 */
export function recordDebugEvent(kind, summary, detail = null) {
  const evt = { time: Date.now(), kind, summary, detail };
  recentEvents.push(evt);
  if (recentEvents.length > MAX_EVENTS) recentEvents.shift();
  for (const fn of subscribers) {
    try {
      fn(evt);
    } catch {
      // 单个订阅者（SSE 连接）写失败不影响其余订阅者与引擎本身
    }
  }
  return evt;
}

/** SSE 订阅。返回退订函数 */
export function subscribeDebugEvents(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

export function getRecentDebugEvents() {
  return [...recentEvents];
}

/* ------------------------- 生命周期 ------------------------- */

/**
 * 注入依赖（index.js 启动时调用一次）。
 * @param {object} opts
 * @param {import('./detector.js').Detector} opts.detector
 * @param {import('./dataStore.js').DataStore} [opts.dataStore] recordHistory=true 时才需要
 * @param {import('./statusRecorder.js').StatusRecorder} [opts.statusRecorder]
 *   调试窗口与真实历史库的隔离点：接管开始就地封口真实段，显式 recordHistory 落 debug 段
 * @param {(f: {rms:number,peak:number,status:string,durationSec:number}) => void} [opts.volumeBroadcaster]
 * @param {(listening: boolean) => void} [opts.listenBroadcaster]
 */
export function initDebugEngine({
  detector: d,
  dataStore: ds = null,
  statusRecorder: sr = null,
  volumeBroadcaster: vb = null,
  listenBroadcaster: lb = null,
}) {
  detector = d;
  dataStore = ds;
  statusRecorder = sr;
  volumeBroadcaster = vb;
  listenBroadcaster = lb;
}

/**
 * 调试接管开始的封口钩子（供 index.js 在挂载顺序更早时也能装上）。
 * 接管期间模拟出来的状态既不进真实段序列，也不被当成真实在线时间。
 * @param {(at?: number) => void} fn
 */
export function setDebugSealHook(fn) {
  sealHook = typeof fn === 'function' ? fn : null;
}
let sealHook = null;

/** 接管开启前统一调用：把当前真实段就地封口（调试窗口成为历史里的空洞） */
function sealRealSegment() {
  try {
    if (sealHook) sealHook();
    else statusRecorder?.sealForDebug();
  } catch (e) {
    console.warn('[Debug] 真实状态段封口失败:', e?.message ?? e);
  }
}

export function isDebugOverrideActive() {
  return override !== null;
}

export function getOverrideState() {
  if (!override) return { active: false };
  return {
    active: true,
    reason: override.reason,
    startedAt: override.startedAt,
    expiresAt: override.expiresAt,
    restoreStatus: override.restoreStatus,
    remainingMs: override.expiresAt > 0 ? Math.max(0, override.expiresAt - Date.now()) : 0,
  };
}

export function getDebugSeq() {
  return seq;
}

/* ------------------------- 内部工具 ------------------------- */

function addTimer(t) {
  timers.push(t);
  return t;
}

function clearTimers() {
  for (const t of timers) {
    clearTimeout(t);
    clearInterval(t);
  }
  timers = [];
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (!override || !detector) return;
    // 模拟离线时不维持心跳——离线就是要让看门狗/离线推送自然成立
    if (detector.status === STATUS.OFFLINE) return;
    detector.markDataFresh();
    const rms = override.rms ?? 300;
    volumeBroadcaster?.({
      rms,
      peak: Math.round(rms * 1.8),
      status: detector.status,
      durationSec: detector.getDurationSec(),
    });
  }, HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

/**
 * 获取接管锁（替换式：新操控先释放旧锁再上锁，永远只有一套定时器在跑）。
 * @param {string} reason 调试台展示的原因标签
 */
function acquireOverride(reason, { expiresAt = 0, restoreStatus = STATUS.AWAKE, rms = 300 } = {}) {
  releaseOverride({ restore: false, silent: true });
  // 接管开始 = 真实数据链路被暂停：就地把真实段封口
  sealRealSegment();
  override = { reason, startedAt: Date.now(), expiresAt, restoreStatus, rms };
  startHeartbeat();
  return override;
}

/**
 * 释放接管：清全部定时器 + 还原离线确认窗口。
 * 刻意不调用 resetNotifyThrottles()：换锁（acquireOverride 内部走本函数）
 * 与到期自动恢复都会经过这里，若顺手清零会毁掉两条真实语义——
 * ① 关闭 bypassThrottle 的连发：第 2 次哭声本应撞 60s 冷却，清零就测不出来；
 * ② 离线速推已推送后释放：offlinePushed 被抹掉会让「监护已恢复」永远发不出。
 * 节流/看门狗清零只由 POST /api/debug/reset-throttles 显式触发。
 * @param {object} [opts]
 * @param {boolean} [opts.restore] 是否把 detector 恢复到锁记录的 restoreStatus
 * @param {boolean} [opts.silent] 不写调试事件（换锁时的内部释放用）
 */
export function releaseOverride({ restore = true, silent = false } = {}) {
  clearTimers();
  stopHeartbeat();
  setOfflineConfirmOverride(null);
  const prev = override;
  override = null;
  if (prev && restore && detector) {
    // 恢复态不带 debug 标记——恢复是「回归正常业务」，走普通事件流；
    // 但带 restore 标记：它不是真实测量结果，状态段记录器据此不写真实历史
    detector.forceStatus(prev.restoreStatus, { restore: true });
  }
  if (!silent) {
    // 非换锁释放（到期/手动）：调试监听态一并复位，设备真实回执到达会覆盖回真值
    listenBroadcaster?.(false);
    recordDebugEvent('override', '已释放调试接管');
  }
  return prev;
}

/** 组装 debug 字段（随 statusChange 广播到 App，App 端调试模式据此放行高频通知） */
function buildDebugFlag({ bypassThrottle = true, allowForeground = false, stackNotify = true, extra = null } = {}) {
  return {
    seq: (seq += 1),
    bypassThrottle,
    allowForeground,
    stackNotify,
    ...(extra || {}),
  };
}

/**
 * 调试态显式 `recordHistory=true` 的落库语义（唯一定义，勿再分散描述）：
 *
 *   1. **采样表（samples）**：一定写入一条。这是原始/诊断数据源，
 *      可在 `/api/history` 的**分页模式**（不带 from/to）的 total 与 items 里看到。
 *   2. **状态段（status_segments）**：仅当本次模拟**有真实时长**（durationMs > 0）
 *      才写一条 `source='debug'` 行。零时长的切换（如 durationSec=0 的快捷状态、
 *      连发压测的每次上升沿）不代表任何时间区间，写进去只是 0ms 脏行，
 *      `dataStore.addSegment` 也会直接丢弃——这里先判掉，避免「以为写了其实没写」。
 *
 * 关键约束：debug 段**永远不会**出现在历史页或统计页。
 * `/api/history`（区间模式）与 `/api/stats/*` 都只查 `sources=['device']`，
 * 这是保证两页数字一致、且调试台不污染真实口径的硬前提。
 * 调试回路自身仍可在状态段表里看到这些行（便于诊断），但不参与任何业务指标。
 *
 * @param {number} rms
 * @param {boolean} recordHistory
 * @param {number} [durationMs] 段时长（哭声模拟按 durationSec 传入，状态切换缺省 0）
 * @returns {boolean} 是否额外写了一条 debug 状态段
 */
function recordCrySample(rms, recordHistory, durationMs = 0) {
  if (!recordHistory) return false;
  dataStore?.addRecord(rms, Math.round(rms * 1.8), STATUS.CRYING);
  if (!(durationMs > 0)) return false;
  return Boolean(statusRecorder?.addDebugSegment({
    status: STATUS.CRYING,
    startTime: Date.now(),
    durationMs,
  }));
}

/* ------------------------- 对外操控（routes/debug.js 调用） ------------------------- */

/**
 * 模拟一次哭声。立即或 delaySec 后触发；durationSec 到期自动恢复 restoreStatus。
 * @returns {{ seq: number, scheduled: boolean, delaySec: number }}
 */
export function forceCry(opts = {}) {
  const {
    durationSec = 10,
    delaySec = 0,
    rms = 320,
    recordHistory = false,
    bypassThrottle = true,
    allowForeground = false,
    stackNotify = true,
    restoreStatus = STATUS.AWAKE,
  } = opts;

  const fire = () => {
    const debug = buildDebugFlag({ bypassThrottle, allowForeground, stackNotify });
    acquireOverride(`crying #${debug.seq}`, {
      expiresAt: Date.now() + durationSec * 1000,
      restoreStatus,
      rms,
    });
    detector.forceStatus(STATUS.CRYING, { debug, bypassCooldown: true, origin: STATUS_DEBUG_ORIGIN });
    recordCrySample(rms, recordHistory, durationSec * 1000);
    recordDebugEvent('cry', `模拟哭声 #${debug.seq}（持续 ${durationSec}s）`, debug);
    addTimer(setTimeout(() => {
      // 只在仍是本次哭声的锁上自动恢复；期间被新操控换锁则交给新锁管理
      if (override?.reason === `crying #${debug.seq}`) releaseOverride({ restore: true });
    }, durationSec * 1000));
  };

  if (delaySec > 0) {
    // 先释放旧接管再挂延时定时器：否则上一轮锁的到期自动恢复回调会在延时窗内
    // clearTimers() 连带取消本定时哭声（实证：立即哭声后马上点「延迟 5s 测锁屏」，
    // 旧锁 2s 到期回调把 5s 定时静默吞掉，锁屏场景永远等不到触发）。
    // 换锁语义 = 结束当前一切模拟，干净等完延时窗再开哭
    if (override) releaseOverride({ restore: true });
    addTimer(setTimeout(fire, delaySec * 1000));
    recordDebugEvent('cry', `已定时 ${delaySec}s 后模拟哭声`);
    return { seq: seq + 1, scheduled: true, delaySec };
  }
  fire();
  return { seq, scheduled: false, delaySec: 0 };
}

/**
 * 连发压测：count 次哭声按 intervalSec 间隔触发，每次之间回落 awake
 * 制造清晰上升沿（App 端连出多条带序号通知 / ntfy 高频投递）。
 */
export function forceBurst(opts = {}) {
  const {
    count = 5,
    intervalSec = 2,
    rms = 320,
    recordHistory = false,
    bypassThrottle = true,
    allowForeground = false,
    stackNotify = true,
    restoreStatus = STATUS.AWAKE,
  } = opts;

  // 每发哭声保持 0.5~3s 后回落，短于 intervalSec 保证下一发是干净的状态上升沿
  const holdMs = Math.min(Math.max(intervalSec * 1000 - 500, 500), 3000);
  acquireOverride(`连发压测 ×${count}`, {
    expiresAt: Date.now() + count * intervalSec * 1000 + holdMs,
    restoreStatus,
    rms,
  });
  recordDebugEvent('burst', `连发压测开始：${count} 次 × ${intervalSec}s`);

  let i = 0;
  const tick = () => {
    i += 1;
    const debug = buildDebugFlag({ bypassThrottle, allowForeground, stackNotify, extra: { burst: i } });
    detector.forceStatus(STATUS.CRYING, { debug, bypassCooldown: true, origin: STATUS_DEBUG_ORIGIN });
    recordCrySample(rms, recordHistory);
    recordDebugEvent('cry', `连发 #${i}/${count} 哭声`, debug);
    if (i < count) {
      addTimer(setTimeout(() => {
        if (override) detector.forceStatus(STATUS.AWAKE, { origin: STATUS_DEBUG_ORIGIN });
      }, holdMs));
      addTimer(setTimeout(tick, intervalSec * 1000));
    } else {
      addTimer(setTimeout(() => {
        if (override?.reason === `连发压测 ×${count}`) releaseOverride({ restore: true });
      }, holdMs));
    }
  };
  tick();
  return { count, intervalSec };
}

/**
 * 快捷切换状态（sleeping/awake/playing/offline）。
 * - 非 offline：开启接管并按 durationSec 维持（0 = 维持到手动释放）。
 * - offline：同样开启接管持锁（阻挡真实 ESP32 audio 帧喂入，
 *   否则下一个 500ms 采样立刻把 offline 冲回 awake；心跳侧已有
 *   status===OFFLINE 跳过刷新 lastDataTime 的分支，离线看门狗语义自然成立），
 *   可临时缩短离线确认窗口（offlineConfirmSec，如 3s 快速验证「离线速推」）。
 *   若已在 offline 再次点击：先复位到 awake（取消旧确认看门狗/补发恢复通知）
 *   再重新进入 offline，重新武装新的确认窗口。
 */
export function forceStatusNow(opts = {}) {
  const {
    status,
    durationSec = 0,
    rms = null,
    recordHistory = false,
    offlineConfirmSec = null,
    restoreStatus = STATUS.AWAKE,
  } = opts;

  if (status === STATUS.OFFLINE) {
    const wasOffline = detector.status === STATUS.OFFLINE;
    if (wasOffline) {
      // 先复位：handler 挂点会 deviceCameBack 取消旧看门狗（推过失联则补发恢复）
      detector.forceStatus(STATUS.AWAKE, { origin: STATUS_DEBUG_ORIGIN });
    }
    acquireOverride('模拟离线', { restoreStatus: STATUS.AWAKE, rms: rms ?? 300 });
    if (offlineConfirmSec != null) {
      // 必须在 acquireOverride 之后设置——其内部 releaseOverride 会先还原窗口
      setOfflineConfirmOverride(offlineConfirmSec * 1000);
    }
    detector.forceStatus(STATUS.OFFLINE, { origin: STATUS_DEBUG_ORIGIN });
    recordDebugEvent('status', offlineConfirmSec != null
      ? `模拟设备离线（确认窗口缩短至 ${offlineConfirmSec}s${wasOffline ? '，已重新武装看门狗' : ''}）`
      : '模拟设备离线');
    return { status };
  }

  acquireOverride(`状态 ${status}`, {
    expiresAt: durationSec > 0 ? Date.now() + durationSec * 1000 : 0,
    restoreStatus,
    rms: rms ?? 300,
  });
  detector.forceStatus(status, { origin: STATUS_DEBUG_ORIGIN });
  if (recordHistory && dataStore) {
    const r = rms ?? 300;
    // 采样一定写；状态段只在模拟有真实时长时才写（语义见 recordCrySample 注释）
    dataStore.addRecord(r, Math.round(r * 1.8), status);
    if (durationSec > 0) {
      statusRecorder?.addDebugSegment({
        status,
        startTime: Date.now(),
        durationMs: durationSec * 1000,
      });
    }
  }
  recordDebugEvent('status', `切换状态 → ${status}${durationSec > 0 ? `（${durationSec}s 后恢复）` : ''}`);
  if (durationSec > 0) {
    addTimer(setTimeout(() => {
      if (override?.reason === `状态 ${status}`) releaseOverride({ restore: true });
    }, durationSec * 1000));
  }
  return { status };
}

/** 模拟「有动静」事件（睡眠中短暂响动，不改主状态） */
export function simulateNoise({ rms = 130, recordHistory = false } = {}) {
  detector.emitNoise({ rms, recordHistory });
  recordDebugEvent('noise', `模拟「有动静」事件（RMS=${rms}${recordHistory ? '，已落历史库' : ''}）`);
  return { rms };
}

/** 手动推送单帧自定义音量（调试台 RMS 滑块拖动用；不影响 detector 状态机） */
export function pushVolumeFrame({ rms, peak = null }) {
  volumeBroadcaster?.({
    rms,
    peak: peak ?? Math.round(rms * 1.8),
    status: detector?.status,
    durationSec: detector?.getDurationSec() ?? 0,
  });
  recordDebugEvent('volume', `手动音量帧 RMS=${rms}`);
  return { rms };
}

/** 模拟设备监听态广播（设备真实回执到达时会被覆盖回真值） */
export function setListenState(listening) {
  listenBroadcaster?.(!!listening);
  recordDebugEvent('listen', `监听态 → ${listening ? '开' : '关'}`);
  return { listening: !!listening };
}

/**
 * 停止所有定时模拟/压测并释放锁。
 * @param {string} [restoreStatus] 'sleeping'|'awake' 强制落到该态；'release'/缺省 保持当前态
 */
export function stopAllSimulations(restoreStatus) {
  const had = override !== null;
  if (restoreStatus === STATUS.SLEEPING || restoreStatus === STATUS.AWAKE) {
    releaseOverride({ restore: false, silent: true });
    detector.forceStatus(restoreStatus, { origin: STATUS_DEBUG_ORIGIN });
  } else {
    releaseOverride({ restore: true, silent: true });
    // 「释放接管」也结束离线模拟：调试置出的 offline 不走 Override 锁，
    // 上面 restore 分支覆盖不到，这里显式带回在线态（离线速推测完一键收尾）
    if (detector.status === STATUS.OFFLINE) {
      detector.forceStatus(STATUS.AWAKE, { origin: STATUS_DEBUG_ORIGIN });
    }
  }
  // 显式「停止所有模拟」语义 = 一切回到正常态：调试监听态复位
  listenBroadcaster?.(false);
  recordDebugEvent('override', had ? '已停止所有模拟并释放接管' : '无进行中的模拟，已复位');
}

/** /api/debug/state 快照（本引擎部分） */
export function getDebugEngineState() {
  return {
    override: getOverrideState(),
    seq,
    recentEvents: getRecentDebugEvents(),
  };
}
