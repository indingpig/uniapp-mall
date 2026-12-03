/**
 * 后台保活（Android 前台服务 + 电池优化白名单 + 厂商自启动引导）
 *
 * 分层：前台服务本体在 uts-keepalive UTS 插件（Kotlin 层，改插件需重打自定义
 * 基座）；本文件是业务侧封装——插件的启停转发、电池优化白名单申请、厂商自启动
 * 页跳转，全部只在 APP 端生效，H5/小程序端为无副作用空实现，设置页与 App.vue
 * 无需再做平台判断（分区显隐用 isKeepAliveAvailable）。
 *
 * plus.android 桥接可靠性结论（2026-11-17 真机，详见 saveWav.ts）：
 * - 类名 importClass + new 出来的对象方法表齐全，可放心调用
 * - 桥接返回实例（runtimeMainActivity 的 Activity 除外）的方法调用不保证可用，
 *   一律 try/catch 兜底，失败降级为引导文案
 */

// #ifdef APP-PLUS
import { getWsState, heartbeat, isRunning, setDebugMode, setForeground, start, stop, updateConfig } from '@/uni_modules/uts-keepalive';
// #endif
import { getFamilyMember, getFamilyOwner } from '@/utils/family';
import { syncHmsPushToken, unbindHmsPushToken } from '@/utils/hmsPush';
import { loadMonitorSettings } from '@/utils/monitorSettings';
import { resolveApiBaseUrl } from '@/utils/server';
import { hasLocalPairing } from '@/utils/storage';

/* plus 官方类型未覆盖 android 桥的动态成员，按运行时真实能力做结构化断言（同 saveWav.ts） */
interface AndroidBridge {
  runtimeMainActivity: () => {
    getPackageName: () => string;
    startActivity: (intent: unknown) => void;
    /** Context 方法：saveWav 真机已验证 Activity 实例方法编组可靠（getPackageName 同类） */
    getSystemService: (name: string) => unknown;
  };
  /** 入参可为类名（返回类包装）或实例（注册该方法表，不保证生效，需 try/catch） */
  importClass: (o: unknown) => unknown;
  /**
   * 在原生实例上调用方法：bridge.invoke(instance, 'methodName', ...args)。
   * 桥接返回的实例（如 getSystemService 拿到的 PowerManager）不会自动获得方法表，
   * 只有 invoke 能可靠调到（2026-11-19 真机实测）。
   */
  invoke: (o: unknown, method: string, ...args: unknown[]) => unknown;
}

/** Intent 的可用方法子集（方法表齐全的场景：类名 importClass + new） */
interface IntentLike {
  setAction: (action: string) => IntentLike;
  setData: (uri: unknown) => IntentLike;
  setClassName: (pkg: string, cls: string) => IntentLike;
}

/** Settings 类的静态常量子集 */
interface SettingsClass {
  ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS: string;
  ACTION_APPLICATION_DETAILS_SETTINGS: string;
}

/** Uri 类的静态方法子集 */
interface UriClass {
  parse: (s: string) => unknown;
}

/** Build 类的静态字段子集 */
interface BuildClass {
  MANUFACTURER: string;
}

/**
 * 厂商自启动管理页的已知组件（各家 ROM 版本易变，逐个尝试，全失败兜底应用
 * 详情页）。MANUFACTURER 为小写匹配键；Redmi 归属 Xiaomi、iQOO 归属 vivo。
 */
const AUTO_START_TARGETS: Record<string, Array<[string, string]>> = {
  xiaomi: [
    ['com.miui.securitycenter', 'com.miui.permcenter.autostart.AutoStartManagementActivity'],
  ],
  huawei: [
    ['com.huawei.systemmanager', 'com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity'],
    ['com.huawei.systemmanager', 'com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity'],
  ],
  honor: [
    ['com.hihonor.systemmanager', 'com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity'],
  ],
  oppo: [
    ['com.coloros.safecenter', 'com.coloros.safecenter.permission.startup.StartupAppListActivity'],
    ['com.oppo.safe', 'com.oppo.safe.permission.startup.StartupAppListActivity'],
    ['com.coloros.oppoguardelf', 'com.coloros.oppoguardelf.permission.startup.StartupAppListActivity'],
  ],
  oneplus: [
    ['com.coloros.safecenter', 'com.coloros.safecenter.permission.startup.StartupAppListActivity'],
  ],
  vivo: [
    ['com.vivo.permissionmanager', 'com.vivo.permissionmanager.activity.BgStartUpManagerActivity'],
    ['com.iqoo.secure', 'com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity'],
  ],
};

/* ------------------------------------------------------------------ */
/*  前台服务转发                                                        */
/* ------------------------------------------------------------------ */

/** 后台保活 UI/逻辑是否可用（仅 Android 端；iOS 无前台服务概念，设置页据此显隐分区） */
export function isKeepAliveAvailable(): boolean {
  // #ifdef APP-PLUS
  try {
    return uni.getSystemInfoSync().platform === 'android';
  }
  catch { return false; }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

/** keepAlive 偏好是否要求启用保活链路（返回键拦截/App 启动拉起共用判定） */
export function isKeepAliveEnabled(): boolean {
  // #ifdef APP-PLUS
  try {
    return isKeepAliveAvailable() && loadMonitorSettings().keepAlive;
  }
  catch { return false; }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

/**
 * 返回键拦截的执行体：把任务退到后台而不销毁 Activity（Android 主页返回键
 * 默认 finish 主 Activity → webview/JS 死亡 → 前台服务也保不住 WebSocket）。
 * 失败时返回 false，调用方回退默认返回行为（App 退出，由 ntfy 兜底推送接管）。
 */
export function moveTaskToBack(): boolean {
  // #ifdef APP-PLUS
  try {
    const bridge = plus.android as unknown as AndroidBridge;
    const main = bridge.runtimeMainActivity() as unknown as { moveTaskToBack: (goHome: boolean) => boolean };
    return !!main.moveTaskToBack(true);
  }
  catch (e) {
    console.warn('[keepalive] moveTaskToBack 失败:', e);
    return false;
  }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

export function isKeepAliveRunning(): boolean {
  // #ifdef APP-PLUS
  try {
    return isRunning();
  }
  catch { return false; }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

/**
 * App 前后台同步（方案-原生壳WebSocket秒级推送 §2.3）：App.vue onShow/onHide
 * 调用。前台时原生壳默认不弹告警（页面 UI 已呈现哭声态），退后台即放行。
 */
export function setKeepAliveForeground(fg: boolean): void {
  // #ifdef APP-PLUS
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
  // #ifdef APP-PLUS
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
  // #ifdef APP-PLUS
  try {
    return getWsState();
  }
  catch { return 0; }
  // #endif

  // #ifndef APP-PLUS
  return 0;
  // #endif
}

/** 原生壳 WS 是否在线（notify.ts 防双响让权判定：在线时告警由原生层单一来源负责） */
export function isKeepAliveWsConnected(): boolean {
  return getKeepAliveWsState() === 2;
}

/** 收集壳轮询配置：REST 基址 + 家庭 token（member 优先，family.ts:109 同款）+ 本机推送开关 */
function collectShellConfig() {
  const token = getFamilyMember()?.token || getFamilyOwner()?.token;
  return {
    // 尾斜杠兜底，避免拼出 https://host//api/... 双斜杠 URL（审核项 2.3）
    serverUrl: resolveApiBaseUrl().replace(/\/+$/, ''),
    familyToken: token ?? '',
    pushNotify: loadMonitorSettings().pushNotify,
  };
}

/** 启动前台服务并落壳轮询配置（插件内幂等）；失败只记日志不阻塞 UI */
export function startKeepAlive(): void {
  // #ifdef APP-PLUS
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
 * 仅同步壳轮询配置（updateConfig，不强启/不停服务）：token 更新、本机推送
 * 开关切换等变更的轻量收口；服务若在跑，下一个 30s 体检周期即按新配置工作。
 */
export function syncKeepAliveConfig(): void {
  // #ifdef APP-PLUS
  try {
    const config = collectShellConfig();
    updateConfig(config.serverUrl, config.familyToken, config.pushNotify);
  }
  catch (e) {
    console.warn('[keepalive] 同步兜底配置失败:', e);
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
  // HMS 离线推送 Token 同步（阶段二）：共用身份落盘时机，插件侧幂等 +
  // 非华为机静默降级，H5/小程序端为空实现（hmsPush.ts 内部条件编译）
  syncHmsPushToken();
}

export function stopKeepAlive(): void {
  // #ifdef APP-PLUS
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
 *
 * 前台服务只证明「进程/service 还活着」，不证明「JS 在跑、WS 连得上」。服务被
 * START_STICKY 重建而 JS 未恢复时，通知栏会一直写着「后台监护已开启」——这是最
 * 危险的假象。插件侧超过 90s 收不到心跳就把通知改写为「监护已中断」。
 */
export function pingKeepAlive(): void {
  // #ifdef APP-PLUS
  try {
    heartbeat();
  }
  catch (e) {
    console.warn('[keepalive] 心跳上报失败:', e);
  }
  // #endif
}

/* ------------------------------------------------------------------ */
/*  电池优化白名单                                                      */
/* ------------------------------------------------------------------ */

/**
 * 是否已豁免电池优化。桥接实例方法不保证可用，尽力查询。
 * 失败按「未豁免」返回（监护场景 fail-safe：查询失败显示已豁免会让用户误以为
 * 设置完成，实际锁屏即被杀）——设置页会引导用户点行重新检查，重复申请无害
 * （已豁免时系统弹窗直接返回）。
 */
export function isIgnoringBatteryOptimizations(): boolean {
  // #ifdef APP-PLUS
  try {
    const bridge = plus.android as unknown as AndroidBridge;
    const main = bridge.runtimeMainActivity();
    bridge.importClass('android.os.PowerManager'); // 类名注册先行
    // getSystemService 返回的是「安卓服务实例」而不是可 new 的类包装：
    // 对它 importClass 只会返回原对象、不挂方法表，直接 .isIgnoringBatteryOptimizations()
    // 会抛 "is not a function"（2026-11-19 真机实测）。实例方法必须走 invoke。
    const powerManager = main.getSystemService('power');
    const ignored = bridge.invoke(
      powerManager,
      'isIgnoringBatteryOptimizations',
      main.getPackageName(),
    );
    return !!ignored;
  }
  catch (e) {
    console.warn('[keepalive] 电池优化状态查询失败（按未豁免处理）:', e);
    return false;
  }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

/**
 * 弹出系统「忽略电池优化」确认框（REQUEST_IGNORE_BATTERY_OPTIMIZATIONS）。
 * 已豁免时系统不弹框直接返回；这里只负责发起，结果由设置页 onShow 重查状态。
 */
export function requestIgnoreBatteryOptimizations(): boolean {
  // #ifdef APP-PLUS
  try {
    const bridge = plus.android as unknown as AndroidBridge;
    const main = bridge.runtimeMainActivity();
    const Intent = bridge.importClass('android.content.Intent') as unknown as new () => IntentLike;
    const Settings = bridge.importClass('android.provider.Settings') as unknown as SettingsClass;
    const Uri = bridge.importClass('android.net.Uri') as unknown as UriClass;
    const intent = new Intent();
    intent.setAction(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
    intent.setData(Uri.parse(`package:${main.getPackageName()}`));
    main.startActivity(intent);
    return true;
  }
  catch (e) {
    console.warn('[keepalive] 发起电池优化白名单申请失败:', e);
    return false;
  }
  // #endif

  // #ifndef APP-PLUS
  return false;
  // #endif
}

/* ------------------------------------------------------------------ */
/*  厂商自启动页跳转                                                    */
/* ------------------------------------------------------------------ */

/** 兜底：应用详情页（用户可从「电池/自启动」入口自行寻找） */
function openAppDetails(): void {
  // #ifdef APP-PLUS
  try {
    const bridge = plus.android as unknown as AndroidBridge;
    const main = bridge.runtimeMainActivity();
    const Intent = bridge.importClass('android.content.Intent') as unknown as new () => IntentLike;
    const Settings = bridge.importClass('android.provider.Settings') as unknown as SettingsClass;
    const Uri = bridge.importClass('android.net.Uri') as unknown as UriClass;
    const intent = new Intent();
    intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
    intent.setData(Uri.parse(`package:${main.getPackageName()}`));
    main.startActivity(intent);
  }
  catch (e) {
    console.warn('[keepalive] 打开应用详情页失败:', e);
  }
  // #endif
}

/**
 * 尝试跳转当前厂商的自启动管理页（小米手机管家/华为启动管理/OV 自启动等）。
 * 组件名随 ROM 版本漂移，逐个尝试；全部失败跳应用详情页降级。
 */
export function openAutoStartSettings(): void {
  // #ifdef APP-PLUS
  let jumped = false;
  try {
    const bridge = plus.android as unknown as AndroidBridge;
    const main = bridge.runtimeMainActivity();
    const Build = bridge.importClass('android.os.Build') as unknown as BuildClass;
    const brand = (Build.MANUFACTURER || '').toLowerCase();
    const Intent = bridge.importClass('android.content.Intent') as unknown as new () => IntentLike;
    for (const [pkg, cls] of AUTO_START_TARGETS[brand] ?? []) {
      try {
        const intent = new Intent();
        intent.setClassName(pkg, cls);
        main.startActivity(intent);
        jumped = true;
        break;
      }
      catch { /* 该组件在当前 ROM 上不存在，尝试下一个 */ }
    }
  }
  catch (e) {
    console.warn('[keepalive] 自启动页跳转失败:', e);
  }
  if (!jumped)
    openAppDetails();
  // #endif
}
