/**
 * 本地通知（哭声后台提醒）—— Phase 1 空桩
 *
 * 旧版实现在 uniapp/src/utils/notify.ts：依赖 uni.createPushMessage 与 plus.android
 * 运行时权限申请。Phase 2 定案改走 uts-keepalive 的原生 NotificationManager
 * （baby_cry_alert_v2 通道），届时用真实实现替换本文件（导出签名保持不变）。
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

/** App.uvue 的 onAppShow/onAppHide 调用：后台才发系统通知 */
export function setAppForeground(fg: boolean): void {
  appForeground = fg;
}

export function isAppForeground(): boolean {
  return appForeground;
}

export function isNotificationAuthorized(): boolean {
  return true;
}

export function guideOffSystemNotification(): Promise<void> {
  return Promise.resolve();
}

export function ensureNotificationEnabled(): Promise<boolean> {
  return Promise.resolve(true);
}

export function maybeNotifyCry(_debug?: CryDebugOptions): void {}
