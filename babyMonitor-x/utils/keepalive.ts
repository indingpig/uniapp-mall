/**
 * 后台保活业务封装 —— Phase 1 空桩
 *
 * 旧版实现在 uniapp/src/utils/keepalive.ts：依赖 5+ Runtime（plus.android）与
 * uts-keepalive UTS 插件。Phase 2 完成插件适配与自定义基座后，用真实实现替换
 * 本文件（保持导出签名不变，调用方无需改动）。
 */

export function isKeepAliveAvailable(): boolean {
  return false;
}

export function isKeepAliveEnabled(): boolean {
  return false;
}

export function moveTaskToBack(): boolean {
  return false;
}

export function isKeepAliveRunning(): boolean {
  return false;
}

export function setKeepAliveForeground(_fg: boolean): void {}

export function setKeepAliveDebugMode(_v: boolean): void {}

export function getKeepAliveWsState(): number {
  return 0;
}

export function isKeepAliveWsConnected(): boolean {
  return false;
}

export function startKeepAlive(): void {}

export function syncKeepAliveConfig(): void {}

export function ensureKeepAliveSynced(): void {}

export function stopKeepAlive(): void {}

export function pingKeepAlive(): void {}

export function isIgnoringBatteryOptimizations(): boolean {
  return false;
}

export function requestIgnoreBatteryOptimizations(): boolean {
  return false;
}

export function openAutoStartSettings(): void {}
