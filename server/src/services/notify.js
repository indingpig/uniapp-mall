// ===== ntfy 系统级推送兜底 =====
// App 进程被系统杀掉后，App 内的本地通知链路（WS → uni.createPushMessage）全断，
// 这是「手机上收不到哭声提醒」的主因。本模块在 server 端独立于 App 进程存活：
// detector 状态变化时直接把通知投递到 ntfy 主题，家人手机上的 ntfy App
// 订阅同一主题接收（ntfy App 自己维持系统级长连接，本 App 死活都不影响它收）。
//
// 配置全部来自本地 .env：主题名在公共 ntfy.sh 上等同密码（谁订阅谁就能收），
// 与 token 同属敏感信息，严禁提交真实值（见 .env.example 与 AGENTS.md）。

// 设备级「哭声提醒」总闸（family.json 的 deviceSettings，05 设置页所有者可控）。
// 关闭时任何人都收不到哭声推送——设计规范 v1.1.38 副文「关闭后设备检测到哭闹
// 不再通知任何人」。离线警告推送不归它管（本机各自的「离线警告推送」开关控制）。
import { familyStore } from './familyStore.js';

const NTFY_ENABLED = process.env.NTFY_ENABLED === 'true';
const NTFY_URL = (process.env.NTFY_URL || 'https://ntfy.sh').replace(/\/+$/, '');
const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const NTFY_TOKEN = process.env.NTFY_TOKEN || '';
// ntfy JSON 发布模式的 priority 必须是数字 1~5（字符串名仅 HTTP 头模式支持，
// 传 "high" 会 40024 "body must be valid JSON"——2026-12-04 实测）；
// 兼容 env 写字符串名（high/max/min…），数字越界或未知名一律回落 3
const NTFY_PRIORITY_NAME = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
const ntfyPriorityNumber = Number(process.env.NTFY_PRIORITY);
const NTFY_PRIORITY = Number.isInteger(ntfyPriorityNumber) && ntfyPriorityNumber >= 1 && ntfyPriorityNumber <= 5
  ? ntfyPriorityNumber
  : NTFY_PRIORITY_NAME[String(process.env.NTFY_PRIORITY || 'high').toLowerCase()] ?? 3;

/** 节流窗口：状态 noise→cry 反复抖动时，60s 内不重复推送（与 App 侧通知节流对齐） */
const CRY_THROTTLE_MS = Number(process.env.NTFY_CRY_THROTTLE_MS) || 60_000;

/**
 * 失联确认窗口：detector 15s 无数据即转 offline，但 WiFi 瞬断很常见，
 * 持续仍离线才推送，避免瞬断误报打扰（监护系统误报同样消耗信任）。
 * 调试台可用 setOfflineConfirmOverride() 临时缩短（如 3s）快速验证离线/恢复推送。
 */
const OFFLINE_CONFIRM_MS = Number(process.env.NTFY_OFFLINE_CONFIRM_MS) || 60_000;

const getOfflineConfirmMs = () => offlineConfirmOverrideMs ?? OFFLINE_CONFIRM_MS;
let offlineConfirmStartAt = 0;

let lastPushAt = 0;
let offlineConfirmTimer = null;
let offlinePushed = false;
/** 离线确认窗口的调试临时覆盖（毫秒）；null = 用 env 默认值。仅调试台改写 */
let offlineConfirmOverrideMs = null;
/** 最近一次哭声投递结果（脱敏，调试台展示用） */
let lastPushResult = null;
let lastPushAtForDebug = 0;

/** 调试事件回写回调（index.js 注入 recordDebugEvent）。不直接 import debugEngine——
 *  后者已依赖本模块（setOfflineConfirmOverride），反向引用会成循环依赖 */
let debugEventRecorder = null;

/** 挂调试台时注入；未挂载时保持 null，零开销 */
export function setNotifyDebugRecorder(fn) {
  debugEventRecorder = typeof fn === 'function' ? fn : null;
}

/** 推送链路调试事件统一回写口（summary/detail 均已脱敏，不含 topic/token/url） */
function recordPushDebug(summary, detail = null) {
  debugEventRecorder?.('push', summary, detail);
}

/** 统一投递口。不 await——推送成败与 WS 广播无关，不能拖慢事件层；
 * 失败只记日志（不回显 topic/token，避免日志泄敏）。
 * 结果同步记入 lastPushResult 供调试台展示（只记状态枚举，不含任何敏感值）。 */
function sendNtfy({ title, message, tags, priority }) {
  lastPushResult = { status: 'dispatching', at: Date.now() };
  fetch(`${NTFY_URL}/`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(NTFY_TOKEN ? { Authorization: `Bearer ${NTFY_TOKEN}` } : {}),
    },
    body: JSON.stringify({ topic: NTFY_TOPIC, title, message, tags, priority }),
    signal: AbortSignal.timeout(5000),
  })
    .then((res) => {
      if (res.ok) {
        lastPushResult = { status: 'sent', at: Date.now() };
        console.log(`[Notify] ntfy push sent: ${title}`);
        recordPushDebug(`ntfy 投递成功: ${title}`, { status: 'sent' });
      } else {
        lastPushResult = { status: `http_${res.status}`, at: Date.now() };
        console.error('[Notify] ntfy push failed: HTTP', res.status);
        recordPushDebug(`ntfy 投递失败: HTTP ${res.status}`, { status: `http_${res.status}` });
      }
    })
    .catch((err) => {
      lastPushResult = { status: 'error', at: Date.now() };
      console.error('[Notify] ntfy push error:', err.message);
      recordPushDebug(`ntfy 投递异常: ${err.message}`, { status: 'error' });
    });
}

const enabled = () => NTFY_ENABLED && NTFY_TOPIC;

/** 距下次哭声推送解冻还剩多少毫秒（0 = 已解冻） */
function throttleRemainingMs() {
  return Math.max(0, CRY_THROTTLE_MS - (Date.now() - lastPushAt));
}

/**
 * 哭声兜底推送，detector 进入 crying 的瞬间调用（handler.js statusChange 挂点）。
 * 未启用/未配置主题时静默跳过。
 * @param {object} [opts]
 * @param {boolean} [opts.bypassThrottle] 调试通路：跳过 60s 节流（连发压测用）
 * @returns {{ status: 'sent'|'skipped_disabled'|'skipped_muted'|'skipped_throttled',
 *            throttleRemainingMs?: number }} 供调试台与日志展示
 */
export function pushCry({ bypassThrottle = false } = {}) {
  if (!enabled()) return { status: 'skipped_disabled' };
  // 哭声提醒总闸：设备级关闭时跳过推送（v1.1.38，读取失败按开启处理在 store 内兜底）
  if (!familyStore.getDeviceSettings().cryAlertEnabled) {
    return { status: 'skipped_muted', throttleRemainingMs: throttleRemainingMs() };
  }
  const remaining = throttleRemainingMs();
  if (remaining > 0 && !bypassThrottle) {
    return { status: 'skipped_throttled', throttleRemainingMs: remaining };
  }
  lastPushAt = Date.now();
  lastPushAtForDebug = lastPushAt;

  sendNtfy({
    title: '宝宝哭了',
    message: '检测到哭声，快去看看宝宝',
    tags: ['baby', 'rotating_light'],
    priority: NTFY_PRIORITY,
  });
  return { status: 'sent' };
}

/** 调试台快照：ntfy 运行态（脱敏——绝不返回 topic/token/url 真实值） */
export function getNotifyDebugState() {
  const pending = offlineConfirmTimer !== null;
  return {
    enabled: NTFY_ENABLED,
    configured: Boolean(NTFY_TOPIC),
    throttleRemainingMs: throttleRemainingMs(),
    offlineConfirmPending: pending,
    offlineConfirmRemainingMs: pending
      ? Math.max(0, getOfflineConfirmMs() - (Date.now() - offlineConfirmStartAt))
      : 0,
    lastPushResult,
    lastPushAt: lastPushAtForDebug,
    offlineConfirmMs: getOfflineConfirmMs(),
  };
}

/** 调试台：清零哭声节流与离线看门狗状态（含取消未确认的离线定时器） */
export function resetNotifyThrottles() {
  lastPushAt = 0;
  lastPushAtForDebug = 0;
  if (offlineConfirmTimer) {
    clearTimeout(offlineConfirmTimer);
    offlineConfirmTimer = null;
  }
  offlinePushed = false;
}

/** 调试台：临时覆盖离线确认窗口（如 60s → 3s 快速验证离线/恢复推送）；null 恢复默认 */
export function setOfflineConfirmOverride(ms = null) {
  offlineConfirmOverrideMs = typeof ms === 'number' && ms >= 0 ? ms : null;
}

/**
 * 设备转 offline（handler.js 挂点）。开一个确认窗口：窗口结束时仍离线才推送，
 * 期间恢复则静默取消（瞬断不打扰）。isStillOffline 由调用方闭包提供，
 * 挂点处无需感知 detector 内部状态。
 */
export function deviceWentOffline(isStillOffline) {
  if (!enabled()) return;
  if (offlineConfirmTimer) return;
  offlineConfirmStartAt = Date.now();
  offlineConfirmTimer = setTimeout(() => {
    offlineConfirmTimer = null;
    if (!isStillOffline()) return;
    offlinePushed = true;
    recordPushDebug('离线确认窗口期满，失联推送已发起');
    sendNtfy({
      title: '监护器失联',
      message: '设备已离线超过一分钟，请检查设备电源与网络',
      tags: ['baby', 'warning'],
      priority: NTFY_PRIORITY,
    });
  }, getOfflineConfirmMs());
}

/** 设备恢复上线：取消未确认的看门狗；仅当离线推送真发过才发恢复通知（短瞬断不发） */
export function deviceCameBack() {
  if (offlineConfirmTimer) {
    clearTimeout(offlineConfirmTimer);
    offlineConfirmTimer = null;
  }
  if (!offlinePushed) return;
  offlinePushed = false;
  recordPushDebug('设备恢复在线，恢复推送已发起');
  sendNtfy({
    title: '监护已恢复',
    message: '设备重新上线，恢复监护',
    tags: ['baby', 'white_check_mark'],
    priority: 'default',
  });
}

/** 启动时提示兜底推送配置状态（只报开关与主题是否配置，不回显真实值） */
export function logNotifyConfig() {
  if (!NTFY_ENABLED) return;
  console.log(
    NTFY_TOPIC
      ? `[Notify] ntfy fallback push enabled (${NTFY_URL})`
      : '[Notify] NTFY_ENABLED=true 但未配置 NTFY_TOPIC，兜底推送未生效',
  );
}
