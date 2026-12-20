/**
 * 本地通知（哭声后台提醒）
 *
 * 仅 Android 端有本地通知能力：统一复用 uts-keepalive 的原生 NotificationManager
 * 与 baby_cry_alert_v2 渠道（高优先级、长震动、闹钟流铃声），不再依赖
 * uni.createPushMessage / uni-push 2.0。WEB/小程序/其它端为无副作用空实现，
 * 「推送通知」开关在那些平台只是存储偏好。
 *
 * 授权判定用 uni 内置 API：uni.getAppAuthorizeSetting().notificationAuthorized
 * （'authorized' | 'denied' | 'not determined' | 'config error'），
 * 引导跳转用 uni.openAppAuthorizeSetting()。Android 13+ 的首次运行时授权
 * 通过 uts-keepalive 导出的 requestPostNotifications() 申请，结果轮询
 * getNotificationPermissionState()（全轮询状态机，不在 JS 侧接原生回调）。
 *
 * 触发链路：useBabyMonitor 收到进入 crying 的状态转换 → maybeNotifyCry() →
 * App 在后台 + 「哭声提醒」「推送通知」双开 + 距上次通知超过节流窗口才发。
 * 前台时不发系统通知（页面内铃声/状态卡已经承担提醒职责）。
 *
 * 单一通知源（2026-12-02 原生壳 WS 秒级推送方案）：Android 保活运行且壳 WS
 * 在线时本模块整体让权——告警由原生层（uts-keepalive 前台服务）负责，本模块
 * 只在壳缺失/未连接/非 Android 端兜底。
 */

import { incrementDebugNotify, isDebugMode } from '@/utils/debugMode';
import { getNotificationPermissionState, isKeepAliveRunning, isKeepAliveWsConnected, notifyCryLocal, requestPostNotifications } from '@/utils/keepalive';
import { loadMonitorSettings } from '@/utils/monitorSettings';

/** 通知节流窗口：哭声状态可能 noise→cry 反复抖动，60s 内不重复打扰 */
const THROTTLE_MS = 60 * 1000;
/** 等待 Android 13+ 运行时权限结果的最长时间与轮询间隔 */
const PERMISSION_WAIT_MS = 60_000;
const PERMISSION_POLL_MS = 250;
const PERMISSION_STATE_GRANTED = 2;
const PERMISSION_STATE_DENIED = 3;

/**
 * 服务端调试台随 statusChange 下发的 debug 标记（方案 §5.2）。
 * 仅当本机调试模式开启时生效；否则整个参数被忽略，行为与现网一致。
 */
export interface CryDebugOptions {
  /** 调试序号：通知标题显示 [调试 #N] */
  seq?: number;
  /** 跳过 60s 节流（连发压测用） */
  bypassThrottle?: boolean;
  /** 允许前台也弹系统通知（默认前台静默，靠页面铃声/状态卡） */
  allowForeground?: boolean;
  /** false = cover 覆盖上一条；true = 通知栏堆叠多条 */
  stackNotify?: boolean;
}

let appForeground = true;
let lastCryNotifyAt = 0;

/** App.uvue 的 onAppShow/onAppHide 调用：后台才发系统通知 */
export function setAppForeground(fg: boolean): void {
  appForeground = fg;
}

/** 读取系统通知授权状态（uni 内置 API，App 3.4+） */
function getNotificationAuthorized(): string {
  const res = uni.getAppAuthorizeSetting() as { notificationAuthorized?: string };
  return res?.notificationAuthorized ?? '';
}

/**
 * Phase 3 迁移 AppModal 前的系统设置引导兜底：统一走 uni.showModal，
 * 交互签名先与 showAppModal 保持一致，后续替换时调用方无需改动。
 */
function confirmWithModal(title: string, content: string, confirmText: string, cancelText: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      uni.showModal({
        title,
        content,
        confirmText,
        cancelText,
        success: res => resolve(!!res.confirm),
        fail: () => resolve(false),
      });
    }
    catch (e) {
      resolve(false);
    }
  });
}

/** 打开系统的应用授权设置页（App 端） */
function openSystemAuthorizeSetting(): void {
  try {
    uni.openAppAuthorizeSetting({});
  }
  catch (e) {
    console.warn('[notify] 打开授权设置失败:', e);
  }
}

/**
 * 系统通知当前是否可用（App 端实时读取；API 不可用/非 App 端返回 true 不阻塞 UI）。
 * 设置页用它让开关如实反映系统状态，maybeNotifyCry 用它做发送前兜底。
 */
export function isNotificationAuthorized(): boolean {
  // #ifdef APP
  try {
    const auth = getNotificationAuthorized();
    return auth === '' || auth === 'authorized';
  }
  catch (e) {
    return true;
  }
  // #endif
  // #ifndef APP
  return true;
  // #endif
}

/** 引导用户去系统设置开启通知；确认并跳转 → true（开关保持打开），取消 → false */
async function guideToSystemSettings(): Promise<boolean> {
  const go = await confirmWithModal(
    '通知已被系统关闭',
    '去系统设置中允许本应用发送通知，才能收到哭声提醒',
    '去设置',
    '暂不',
  );
  if (go)
    openSystemAuthorizeSetting();
  return go;
}

/**
 * 「推送通知」关闭时的系统侧收尾（与主流 App 行为一致）：
 * App 内关闭只停业务推送，若系统通知仍开启，弹确认框引导用户去系统设置
 * 一并关闭；取消则仅保留 App 内关闭。系统通知本来就关着时静默跳过。
 */
export async function guideOffSystemNotification(): Promise<void> {
  // #ifdef APP
  if (!isNotificationAuthorized())
    return;
  const go = await confirmWithModal(
    '同时关闭系统通知？',
    '仅关闭应用内推送会保留系统通知通道。若想彻底不再收到本应用任何提醒，需在系统设置中一并关闭。',
    '去设置',
    '仅关闭应用内',
  );
  if (go)
    openSystemAuthorizeSetting();
  // #endif
}

/**
 * Android 13+ 的 POST_NOTIFICATIONS 运行时授权（UTS 轮询状态机，无回调参数）。
 * 一旦 state=2 放行 / state=3 或超时失败返回 false。
 */
function requestPostNotificationPermission(): Promise<boolean> {
  // #ifdef APP-ANDROID
  requestPostNotifications();
  return new Promise((resolve) => {
    const beganAt = Date.now();
    const tick = () => {
      const state = getNotificationPermissionState();
      if (state === PERMISSION_STATE_GRANTED) {
        resolve(true);
        return;
      }
      if (state === PERMISSION_STATE_DENIED || Date.now() - beganAt >= PERMISSION_WAIT_MS) {
        resolve(false);
        return;
      }
      setTimeout(tick, PERMISSION_POLL_MS);
    };
    setTimeout(tick, PERMISSION_POLL_MS);
  });
  // #endif
  // #ifndef APP-ANDROID
  return Promise.resolve(true);
  // #endif
}

/**
 * 「推送通知」打开时确保通知可用：
 * - authorized → 放行
 * - not determined（Android 13+ 首次开启场景）→ 弹运行时授权，拒绝再引导
 * - denied / config error → 确认框引导跳系统授权设置页（用户确认跳转 → true
 *   保持开关打开；取消 → false 回退开关）
 */
export async function ensureNotificationEnabled(): Promise<boolean> {
  // #ifdef APP
  const auth = getNotificationAuthorized();
  if (auth === 'authorized')
    return true;
  // #ifdef APP-ANDROID
  if (auth === 'not determined') {
    const granted = await requestPostNotificationPermission();
    if (granted)
      return true;
  }
  // #endif
  return guideToSystemSettings();
  // #endif
  // #ifndef APP
  return true;
  // #endif
}

/**
 * 哭声后台通知（含节流与双开关判定）。在状态转换进入 crying 的瞬间调用一次。
 * @param debug 服务端调试标记；仅本机调试模式开启时生效，
 *   非调试模式下被完全忽略——前台拦截 / 授权 / 双开关 / 60s 节流 / cover
 *   覆盖全部与现网行为一致
 */
export function maybeNotifyCry(debug?: CryDebugOptions): void {
  // 原生壳让权（方案-原生壳WebSocket秒级推送 §2.3 防双响）：Android 保活运行
  // 且壳 WS 在线时，告警由原生层单一来源负责（壳侧自带前台门控/总闸/节流四重
  // 门控与调试堆叠），JS 直接 return。壳不在/未连接/非 Android 端走原逻辑兜底
  if (isKeepAliveRunning() && isKeepAliveWsConnected())
    return;

  // 调试通路：仅显式开启调试模式才放行服务端标记
  const dbg = isDebugMode.value ? debug : undefined;
  const bypass = dbg?.bypassThrottle === true;

  if (appForeground && dbg?.allowForeground !== true)
    return;
  if (!isNotificationAuthorized())
    return;

  const { cryAlert, pushNotify } = loadMonitorSettings();
  // 本地偏好显式关闭时拦截（loadMonitorSettings 已为缺省键补默认值）
  if (!cryAlert || !pushNotify)
    return;

  const now = Date.now();
  if (!bypass && now - lastCryNotifyAt < THROTTLE_MS)
    return;
  lastCryNotifyAt = now;

  // #ifdef APP-ANDROID
  try {
    const seq = dbg?.seq;
    const title = typeof seq === 'number' ? `[调试 #${seq}] 宝宝哭了` : '宝宝哭了';
    const content = '检测到哭声，点开看看宝宝的状态';
    const cover = !dbg?.stackNotify; // 默认覆盖上一条，调试堆叠模式才并行多条
    const debugSeq = typeof seq === 'number' ? seq : -1;
    notifyCryLocal(title, content, cover, debugSeq);
    if (dbg)
      incrementDebugNotify();
  }
  catch (e) {
    console.warn('[notify] notifyCryLocal failed', e);
  }
  // #endif
}
