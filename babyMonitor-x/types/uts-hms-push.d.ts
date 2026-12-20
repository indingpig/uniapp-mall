/**
 * uts-hms-push UTS 插件的 TS 类型声明（供 vue-tsc/type-check 使用）。
 * 真值源是插件的 utssdk/app-android/index.uts 导出函数，两处必须保持一致。
 * 业务侧不要直接 import 本插件——统一走 src/utils/hmsPush.ts 封装
 * （插件仅限 APP-PLUS 条件编译内导入，封装层负责平台隔离）。
 */

declare module '@/uni_modules/uts-hms-push' {
  /**
   * 初始化并异步获取 HMS Push Token（幂等：在取中重复调用直接返回）。
   * getToken 为阻塞调用，插件内部已放工作线程；非华为机（无 HMS Core）
   * 静默降级 state=unavailable，不影响启动。
   * @param appId AGC 应用 ID（公开标识，与插件 manifest meta-data 同值）
   */
  export function initAndFetchToken(appId: string): void;
  /**
   * 轮询读口：Token 获取状态。
   * state: 0=idle / 1=fetching / 2=ok / 3=error / 4=unavailable
   * token: 取到的 Push Token（成功时非空）；error: 最近一次错误描述（成功为空串）
   */
  export function getPushTokenState(): { state: number; token: string; error: string };
}
