/**
 * uts-keepalive UTS 插件的 TS 类型声明（供 vue-tsc/type-check 使用）。
 * 真值源是插件的 utssdk/app-android/index.uts 导出函数，两处必须保持一致。
 * 业务侧不要直接 import 本插件——统一走 src/utils/keepalive.ts 封装
 * （插件仅限 APP-PLUS 条件编译内导入，封装层负责平台隔离）。
 */

declare module '@/uni_modules/uts-keepalive' {
  /**
   * 启动前台服务并记录壳轮询配置（幂等：服务已运行时仅刷新配置与活跃标记）。
   * @param serverUrl REST 基址（http(s)://host:port，resolveApiBaseUrl() 产出），空串=不轮询
   * @param familyToken 家庭令牌（无 TTL），空串=不轮询
   * @param pushNotify 本机推送通知开关（只管本机壳告警，不改服务端设备总闸）
   */
  export function start(serverUrl: string, familyToken: string, pushNotify: boolean): void;
  /**
   * 仅刷新壳轮询配置，不强启/不停服务（凭据与设置变更的统一收口；
   * 服务若在跑，下一个 30s 体检周期即按新配置工作）
   */
  export function updateConfig(serverUrl: string, familyToken: string, pushNotify: boolean): void;
  /** 停止前台服务并释放 WakeLock（同步删哨兵文件关闭开机自启门控，零竞态） */
  export function stop(): void;
  /**
   * JS 活性上报：WS 连接期间定期调用。停止上报超过 90s，壳进入兜底/中断态——
   * 防「服务还在、通知还在、实际没监护」的幽灵态。
   */
  export function heartbeat(): void;
  /**
   * 前台服务真实存活判定：ActivityManager 查 :keepalive 进程 + 状态文件 PID
   * 核对，服务被强杀立刻回落 false（不再有内存标记假阳性）。start() 后
   * 1500ms 宽限窗口内宽容返回 true（进程尚未完成初始化时防 UI 闪「已中断」）。
   */
  export function isRunning(): boolean;
  /** App 前后台同步（onShow 传 true / onHide 传 false；前台默认不弹告警，UI 已呈现） */
  export function setForeground(fg: boolean): void;
  /** 本机调试模式同步（放行前台通知与 60s 节流；纯内存态，进程重启归零） */
  export function setDebugMode(enabled: boolean): void;
  /**
   * 原生 WS 连接态：0=断开 / 1=连接中 / 2=已连接 / 3=凭据失效。跨进程只读、
   * 不走宽限：壳未真正连上前如实返回 0（notify.ts 让权判定 fail-safe）。
   */
  export function getWsState(): number;
}
