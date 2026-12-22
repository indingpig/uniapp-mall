/**
 * 后台保活（Android 前台服务 + 电池优化白名单 + 厂商自启动引导）
 *
 * 分层：前台服务、电池优化/自启动/退后台、通知运行时权限与本地通知全部在
 * uts-keepalive UTS 插件（Kotlin 层，改插件需重打自定义基座）；本文件是业务侧
 * 封装——平台隔离、壳连接配置收集、异常兜底与开关判定。仅 Android 端生效，
 * 其它端为无副作用空实现（设置页与 App.uvue 无需再做平台判断，分区显隐用
 * isKeepAliveAvailable）。
 */

// #ifdef APP-ANDROID
import {
  getNotificationPermissionState as nativeGetNotificationPermissionState,
  getWsState,
  heartbeat,
  isIgnoringBatteryOptimizations as nativeIsIgnoringBatteryOptimizations,
  isRunning,
  moveTaskToBack as nativeMoveTaskToBack,
  notifyCryLocal as nativeNotifyCryLocal,
  openAutoStartSettings as nativeOpenAutoStartSettings,
  requestIgnoreBatteryOptimizations as nativeRequestIgnoreBatteryOptimizations,
  requestPostNotifications as nativeRequestPostNotifications,
  setDebugMode,
  setForeground,
  start,
  stop,
  updateConfig,
} from '@/uni_modules/uts-keepalive';
// #endif
import { getFamilyMember, getFamilyOwner } from '@/utils/family';
import { syncHmsPushToken, unbindHmsPushToken } from '@/utils/hmsPush';
import { loadMonitorSettings } from '@/utils/monitorSettings';
import { resolveApiBaseUrl } from '@/utils/server';
import { hasLocalPairing } from '@/utils/storage';

/* ------------------------------------------------------------------ */
/*  前台服务转发                                                        */
/* ------------------------------------------------------------------ */

/** 后台保活 UI/逻辑是否可用（仅 Android 端；iOS 无前台服务概念，设置页据此显隐分区） */
export function isKeepAliveAvailable(): boolean {
  // #ifdef APP-ANDROID
  return true;
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

/** keepAlive 偏好是否要求启用保活链路（返回键拦截/App 启动拉起共用判定） */
export function isKeepAliveEnabled(): boolean {
  // #ifdef APP-ANDROID
  try {
    return isKeepAliveAvailable() && loadMonitorSettings().keepAlive;
  }
  catch (e) {
    return false;
  }
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

/**
 * 返回键拦截的执行体：把任务退到后台而不销毁 Activity（Android 主页返回键
 * 默认 finish 主 Activity → webview/JS 死亡 → 前台服务也保不住 WebSocket）。
 * 失败时返回 false，调用方回退默认返回行为。
 */
export function moveTaskToBack(): boolean {
  // #ifdef APP-ANDROID
  try {
    return nativeMoveTaskToBack();
  }
  catch (e) {
    console.warn('[keepalive] moveTaskToBack 失败:', e);
    return false;
  }
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

export function isKeepAliveRunning(): boolean {
  // #ifdef APP-ANDROID
  try {
    return isRunning();
  }
  catch (e) {
    return false;
  }
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

/**
 * App 前后台同步（方案-原生壳WebSocket秒级推送 §2.3）：App.uvue onAppShow/onAppHide
 * 调用。前台时原生壳默认不弹告警（页面 UI 已呈现哭声态），退后台即放行。
 */
export function setKeepAliveForeground(fg: boolean): void {
  // #ifdef APP-ANDROID
  try {
    setForeground(fg);
  }
  catch (e) {
    console.warn('[keepalive] 前后台同步失败:', e);
  }
  // #endif
}

/**
 * 本机调试模式同步（与 debugMode 开关一致）：放行原生壳的前台告警与 60s 节流，
 * 配合 /debug 调试台连发压测。纯内存态，进程重启归零。
 */
export function setKeepAliveDebugMode(v: boolean): void {
  // #ifdef APP-ANDROID
  try {
    setDebugMode(v);
  }
  catch (e) {
    console.warn('[keepalive] 调试模式同步失败:', e);
  }
  // #endif
}

/**
 * 原生壳 WS 连接态：0=断开 / 1=连接中 / 2=已连接 / 3=凭据失效。
 * 首页调试诊断条与后台守护页的「实时连接」行展示用。
 */
export function getKeepAliveWsState(): number {
  // #ifdef APP-ANDROID
  try {
    return getWsState();
  }
  catch (e) {
    return 0;
  }
  // #endif
  // #ifndef APP-ANDROID
  return 0;
  // #endif
}

/** 原生壳 WS 是否在线（notify.ts 防双响让权判定：在线时告警由原生层单一来源负责） */
export function isKeepAliveWsConnected(): boolean {
  return getKeepAliveWsState() === 2;
}

/** 收集壳连接配置：REST 基址 + 家庭 token（member 优先）+ 本机推送开关 */
function collectShellConfig() {
  const token = getFamilyMember()?.token || getFamilyOwner()?.token;
  return {
    // 尾斜杠兜底，避免拼出 https://host//api/... 双斜杠 URL
    serverUrl: resolveApiBaseUrl().replace(/\/+$/, ''),
    familyToken: token ?? '',
    pushNotify: loadMonitorSettings().pushNotify,
  };
}

/** 启动前台服务并落壳连接配置（插件内幂等）；失败只记日志不阻塞 UI */
export function startKeepAlive(): void {
  // #ifdef APP-ANDROID
  try {
    const config = collectShellConfig();
    start(config.serverUrl, config.familyToken, config.pushNotify);
  }
  catch (e) {
    console.warn('[keepalive] 启动前台服务失败:', e);
  }
  // #endif
}

/**
 * 仅同步壳连接配置（updateConfig，不强启/不停服务）：凭据与设置变更的轻量收口；
 * 服务在跑时经 ACTION_CTRL 广播即时生效，凭据变化会断旧连新。
 */
export function syncKeepAliveConfig(): void {
  // #ifdef APP-ANDROID
  try {
    const config = collectShellConfig();
    updateConfig(config.serverUrl, config.familyToken, config.pushNotify);
  }
  catch (e) {
    console.warn('[keepalive] 同步壳连接配置失败:', e);
  }
  // #endif
}

/**
 * 保活配置全量对齐：守护开关开着且已配对 → 走完整启动（含服务拉起）；
 * 否则仅同步配置。登录/注册/扫码加入等「身份落盘但不重跑 onLaunch」的
 * 流程收口用（凭据刚落盘，立即让壳具备兜底能力）。
 */
export function ensureKeepAliveSynced(): void {
  if (isKeepAliveEnabled() && hasLocalPairing()) {
    startKeepAlive();
  }
  else {
    syncKeepAliveConfig();
  }
  // HMS 离线推送 Token 同步：共用身份落盘时机，插件侧幂等；
  // 非华为机静默降级，非 Android 端为空实现（hmsPush.ts 内部条件编译）
  syncHmsPushToken();
}

export function stopKeepAlive(): void {
  // #ifdef APP-ANDROID
  try {
    stop();
  }
  catch (e) {
    console.warn('[keepalive] 停止前台服务失败:', e);
  }
  // #endif
  // 用户显式退出后台监护：主动解绑本机 HMS 推送 Token（服务端不再下发）
  unbindHmsPushToken();
}

/**
 * 上报一次 JS 活性（WS 连接期间由 useBabyMonitor 定期调用）。
 * 原生壳已自带秒级 WS，JS 心跳仅作诊断保留：时间戳仅供 adb 排障读取。
 */
export function pingKeepAlive(): void {
  // #ifdef APP-ANDROID
  try {
    heartbeat();
  }
  catch (e) {
    console.warn('[keepalive] 心跳上报失败:', e);
  }
  // #endif
}

/* ------------------------------------------------------------------ */
/*  电池优化白名单 / 厂商自启动页（原生实现已沉入 uts-keepalive）         */
/* ------------------------------------------------------------------ */

/**
 * 是否已豁免电池优化。查询失败按「未豁免」返回（监护场景 fail-safe：查询失败
 * 显示已豁免会让用户误以为设置完成，实际锁屏即被杀）。
 */
export function isIgnoringBatteryOptimizations(): boolean {
  // #ifdef APP-ANDROID
  try {
    return nativeIsIgnoringBatteryOptimizations();
  }
  catch (e) {
    console.warn('[keepalive] 电池优化状态查询失败（按未豁免处理）:', e);
    return false;
  }
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

/**
 * 弹出系统「忽略电池优化」确认框（REQUEST_IGNORE_BATTERY_OPTIMIZATIONS）。
 * 已豁免时系统不弹框直接返回；这里只负责发起，结果由设置页 onShow 重查状态。
 */
export function requestIgnoreBatteryOptimizations(): boolean {
  // #ifdef APP-ANDROID
  try {
    return nativeRequestIgnoreBatteryOptimizations();
  }
  catch (e) {
    console.warn('[keepalive] 发起电池优化白名单申请失败:', e);
    return false;
  }
  // #endif
  // #ifndef APP-ANDROID
  return false;
  // #endif
}

/**
 * 尝试跳转当前厂商的自启动管理页（厂商列表与兜底应用详情页在 UTS 插件内）。
 * 组件名随 ROM 版本漂移，逐个尝试；全部失败跳应用详情页降级。
 */
export function openAutoStartSettings(): void {
  // #ifdef APP-ANDROID
  try {
    nativeOpenAutoStartSettings();
  }
  catch (e) {
    console.warn('[keepalive] 自启动页跳转失败:', e);
  }
  // #endif
}

/* ------------------------------------------------------------------ */
/*  通知权限与本地通知（原生实现在 uts-keepalive，复用告警渠道）          */
/* ------------------------------------------------------------------ */

/**
 * 发起 Android 13+ POST_NOTIFICATIONS 运行时权限申请（异步；结果轮询
 * getNotificationPermissionState）。全轮询、无回调参数，跨平台安全。
 */
export function requestPostNotifications(): void {
  // #ifdef APP-ANDROID
  try {
    nativeRequestPostNotifications();
  }
  catch (e) {
    console.warn('[keepalive] 申请通知权限失败:', e);
  }
  // #endif
}

/**
 * 通知运行时权限状态：0=未请求/未确定 / 1=请求中 / 2=已授权 / 3=已拒绝或失败。
 * Android < 13 无需该运行时权限，插件恒返回 2；非 Android 端返回 0。
 */
export function getNotificationPermissionState(): number {
  // #ifdef APP-ANDROID
  try {
    return nativeGetNotificationPermissionState();
  }
  catch (e) {
    return 0;
  }
  // #endif
  // #ifndef APP-ANDROID
  return 0;
  // #endif
}

/**
 * 本地哭声通知（仅 Android 生效）：复用 uts-keepalive 的 NotificationManager 与
 * baby_cry_alert_v2 渠道，不再依赖 uni.createPushMessage / uni-push 2.0。
 * @param cover true=覆盖上一条告警；false=堆叠多条
 * @param debugSeq >=0 时使用调试通知槽位，负责 [调试 #N] 压测可观测性
 */
export function notifyCryLocal(title: string, content: string, cover: boolean, debugSeq: number): void {
  // #ifdef APP-ANDROID
  try {
    nativeNotifyCryLocal(title, content, cover, debugSeq);
  }
  catch (e) {
    console.warn('[keepalive] 本地哭声通知失败:', e);
  }
  // #endif
}
