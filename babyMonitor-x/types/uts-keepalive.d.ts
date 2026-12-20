/**
 * uts-keepalive UTS 插件的 TS 类型声明（供 vue-tsc/type-check 使用）。
 * 真值源是插件的 utssdk/app-android/index.uts 导出函数，两处必须保持一致。
 * 业务侧不要直接 import 本插件——统一走 utils/keepalive.ts 封装
 * （插件仅限 APP-ANDROID 条件编译内导入，封装层负责平台隔离）。
 */

declare module '@/uni_modules/uts-keepalive' {
  /**
   * 启动前台服务并记录壳连接配置（幂等：服务已运行时 ACTION_START 重投递刷新配置并立即重连）。
   * @param serverUrl REST 基址（http(s)://host:port，resolveApiBaseUrl() 产出），空串=不建连
   * @param familyToken 家庭令牌（无 TTL），空串=不建连
   * @param pushNotify 本机推送通知开关（只管本机壳告警，不改服务端设备总闸）
   */
  export function start(serverUrl: string, familyToken: string, pushNotify: boolean): void;
  /**
   * 仅刷新壳连接配置，不强启/不停服务（ACTION_CTRL 广播；凭据变化才解除吊销并断旧连新；
   * 服务未跑时 no-op，配置随下次 start() 的 extras 携带过去）
   */
  export function updateConfig(serverUrl: string, familyToken: string, pushNotify: boolean): void;
  /** 停止前台服务并释放 WakeLock（同步删哨兵文件关闭开机自启门控，零竞态） */
  export function stop(): void;
  /**
   * JS 活性上报（诊断兼容保留）：原生壳 WS 已接管告警链路，不再依赖 JS 心跳；
   * 时间戳仅供 adb 排障读取。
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
  /** 本机调试模式同步（开启后才解析服务端 debug 帧；经 ACTION_CTRL_STATE 广播下行） */
  export function setDebugMode(enabled: boolean): void;
  /**
   * 原生 WS 连接态：0=断开 / 1=连接中 / 2=已连接 / 3=凭据失效。跨进程只读、
   * 不走宽限：壳未真正连上前如实返回 0（notify.ts 让权判定 fail-safe）。
   */
  export function getWsState(): number;
}
