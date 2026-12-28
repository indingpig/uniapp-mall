import type { BabyStatusData, DeviceData, VolumeData } from '@/api/baby';
import type { CryDebugOptions } from '@/utils/notify';
import { onBeforeUnmount, onMounted, readonly, ref, watch } from 'vue';
import { fetchBabyStatus, fetchDevice, fetchVolume } from '@/api/baby';
import { STATUS_META, toCardState } from '@/constants/babyStatus';
import { colors } from '@/constants/colors';
import { isDebugMode, recordDebugMessage, setDebugWsConnected } from '@/utils/debugMode';
import { clearFamilyIdentity, getFamilyMember, getFamilyOwner, getFamilyRole } from '@/utils/family';
import { pingKeepAlive, syncKeepAliveConfig } from '@/utils/keepalive';
import { loadMonitorSettings, persistMonitorSettings } from '@/utils/monitorSettings';
import { maybeNotifyCry } from '@/utils/notify';
import { resolveServerUrl } from '@/utils/server';
import { clearPairingRecords } from '@/utils/storage';

const POLL_INTERVAL = 5000;
const RECONNECT_DELAY = 3000;
/** WS 应用层心跳间隔：锁屏/doze 下 NAT 网关会掐掉静默连接，25s 一帧 ping 保持活性 */
const WS_PING_INTERVAL = 25_000;
/**
 * 握手超时（Bug B 修法①）：uni.connectSocket 在网络切换时会进「既不 onOpen 也不
 * onClose 也不 onError」的静默态，重连链断在这里——10s 无 onOpen 即强制断开重排
 */
const HANDSHAKE_TIMEOUT = 10_000;
/**
 * 断线显形阈值（Bug B 修法③）：静默超过该时长把假在线打回 offline，
 * 监护场景「以为在监护、实际没监护」比明确报错危险
 */
const STALE_OFFLINE_MS = 15_000;
/** 守卫轮询间隔：续命重连链 + 假在线显形检查 */
const WATCHDOG_INTERVAL = 5_000;

interface WsMessage {
  type: 'init' | 'statusChange' | 'volume' | 'inference' | 'listenState' | 'familyChanged' | 'deviceSettings' | 'error' | 'otaProgress';
  status?: string;
  durationSec?: number;
  rms?: number;
  peak?: number;
  from?: string;
  to?: string;
  timestamp?: number;
  // inference 消息 (设备端模型识别结果)
  label?: string;
  score?: number;
  // listenState 消息 (设备监听状态回执)
  listening?: boolean;
  // init / deviceSettings 消息：设备级哭声提醒总闸（v1.1.38，服务端真值）
  cryAlertEnabled?: boolean;
  // familyChanged 消息 (成员加入/移除/解散/改称呼广播，与 server family.js 对齐)
  action?: 'added' | 'removed' | 'dissolved' | 'renamed';
  memberId?: string;
  // error 消息 (成员发设备指令被拒等)
  message?: string;
  // 服务端调试台随 statusChange 下发的调试标记（仅 statusChange 帧携带；
  // App 端调试模式关闭时被 maybeNotifyCry 完全忽略，方案 §5.3）
  debug?: CryDebugOptions;
  // init 帧: 当前 OTA 升级运行态（OTA 阶段 1，升级中打开的 App 立即可见）
  otaState?: {
    state: 'idle' | 'triggered' | 'downloading' | 'rebooting' | 'done' | 'failed';
    targetVersion: string | null;
    percent: number;
    error: string | null;
    updatedAt: number;
  };
  // otaProgress 消息 (服务端流式下发固件时节流广播，OTA 阶段 1)。
  // 页面侧进度以 1.5s 轮询 /device 为准（切页回来无缝续接，不强依赖本广播）
  percent?: number;
  version?: string;
  error?: string;
}

export function useBabyMonitor() {
  const status = ref<BabyStatusData>({
    status: 'offline',
    statusText: '连接中...',
    iconKey: 'face-cry',
    iconColor: colors.muted,
    durationSec: 0,
    isOnline: false,
  });

  const volume = ref<VolumeData>({ rms: 0, peak: 0, db: 0, timestamp: Date.now() });
  const device = ref<DeviceData>({
    name: '连接中...',
    connectionText: '等待连接',
    signalStrength: 0,
    isOnline: false,
  });

  const durationSec = ref(0);
  /** 设备是否在跑推理监听（设备端持久偏好, listenState 回执/init 驱动） */
  const listening = ref(false);

  let socket: ReturnType<typeof uni.connectSocket> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let localTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let wsActive = false;
  /** connectWs 进行中（未 onOpen 也未失败）：防握手超时/守卫/手动重连三方竞争重入 */
  let connecting = false;
  /**
   * 最近一次拿到真实数据的时间（WS 消息 / 轮询成功）。假在线显形的统一判据：
   * 与具体通道无关——只要任何数据源超过阈值没供给过真值，就不再相信屏上的在线态
   */
  let lastDataOkAt = 0;

  function applyStatus(s: string) {
    const prevOnline = status.value.isOnline;
    // 文案/取色统一走 STATUS_META（设计规范 v1.1 第 6 节），避免第二份映射漂移
    const meta = STATUS_META[toCardState(s)];
    status.value = {
      status: s as BabyStatusData['status'],
      statusText: meta.text,
      iconKey: 'face-cry',
      iconColor: meta.color,
      durationSec: durationSec.value,
      isOnline: s !== 'offline',
    };
    device.value = { ...device.value, isOnline: s !== 'offline' };
    // 设备从离线恢复在线时同步一次设备元信息（刷新 connectionText/信号强度）
    if (!prevOnline && s !== 'offline')
      refreshDeviceMeta();
  }

  function applyVolume(rms: number, peak: number, newStatus?: string) {
    volume.value = {
      rms,
      peak,
      db: Math.round(20 * Math.log10(Math.max(rms, 1))),
      timestamp: Date.now(),
    };
    if (newStatus && newStatus !== status.value.status) {
      durationSec.value = 0;
      applyStatus(newStatus);
    }
  }

  /**
   * 状态将要转换进 crying 的瞬间发后台通知（必须在 applyStatus 之前判 prev）。
   * 调试模式 + 服务端 bypassThrottle 时：同态重入（crying→crying 连发）也放行，
   * 让调试台连发压测每发都能弹通知；正常路径仍以「非 crying → crying」为准
   */
  function notifyOnCryTransition(next?: string, debug?: CryDebugOptions) {
    const debugBypass = isDebugMode.value && debug?.bypassThrottle === true;
    if (next === 'crying' && (status.value.status !== 'crying' || debugBypass))
      maybeNotifyCry(debug);
  }

  /**
   * 设备级哭声提醒总闸同步（v1.1.38）：init / deviceSettings 帧带来服务端真值，
   * 改写本地 monitorSettings 让 maybeNotifyCry 的设备级门控立即生效——
   * 所有者在另一台手机关掉总闸后，本机后台不再弹哭声本地通知。
   * 值相同则不落盘（所有者本机自己触发的广播回声在此自然收敛为 no-op）。
   */
  function applyRemoteCryAlert(enabled?: boolean) {
    if (typeof enabled !== 'boolean')
      return;
    const s = loadMonitorSettings();
    if (s.cryAlert === enabled)
      return;
    s.cryAlert = enabled;
    persistMonitorSettings(s);
  }

  /**
   * E-13/E-14：本机成员被移除或共享解散 → 立即收敛为未配对空态。
   * 清身份与配对记录后主动断线（防 3s 重连循环），toast 后回首页空态；
   * owner 收到自己触发的 dissolved 广播时本机无成员身份，自然跳过
   */
  function handleFamilyChanged(msg: WsMessage) {
    if (msg.action !== 'removed' && msg.action !== 'dissolved')
      return;
    const me = getFamilyMember();
    if (!me)
      return;
    if (msg.action === 'removed' && msg.memberId && msg.memberId !== me.id)
      return;
    clearFamilyIdentity();
    clearPairingRecords();
    // 凭据已清空，立即把壳轮询配置同步为空（被移除/解散后壳不再带旧 token 轮询）
    syncKeepAliveConfig();
    closeWs();
    stopPolling();
    uni.showToast({ title: '已退出该设备的共享', icon: 'none' });
    setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
  }

  /* -------------------- WebSocket -------------------- */

  function clearHandshake() {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  }

  function connectWs() {
    // 重入守卫：握手超时守卫/5s 守卫/手动 reconnect 三方可能同时触发
    if (connecting || wsActive)
      return;
    // 每次连接现读地址：家人加入/重新配对后无需重启 App 即生效
    const wsUrl = resolveServerUrl();
    if (!wsUrl) {
      console.warn('[WS] 未配置服务器地址（配对或加入家庭监护后可用）');
      return;
    }
    // 家庭 token 上行（S-07）：server 据此判角色，成员端设备指令会被拒。
    // 无身份不连 WS（全局 401 收敛）：server 已在握手期拒绝无 token 连接，
    // 盲连等于每 3 秒送一次注定被拒的握手（方案 §3）；数据靠轮询兜底，
    // 认领/加入入口见首页与设置页
    const familyToken = getFamilyMember()?.token || getFamilyOwner()?.token;
    if (!familyToken) {
      console.warn('[WS] 无家庭身份，跳过 WS 连接（数据走轮询，认领/加入后自动恢复）');
      return;
    }
    connecting = true;
    const url = `${wsUrl}${wsUrl.includes('?') ? '&' : '?'}ftoken=${familyToken}`;
    console.warn('[WS] connect', url);
    // 必须传 complete 回调才返回 SocketTask（不传回调时返回 Promise，
    // success 回调里的 res 不是 SocketTask）
    socket = uni.connectSocket({ url, complete: () => {} });

    // Bug B 修法①：connectSocket 在网络切换时会进「既不 onOpen 也不 onClose
    // 也不 onError」的静默态，重连链断在这里——超时强制断开重排
    clearHandshake();
    handshakeTimer = setTimeout(() => {
      handshakeTimer = null;
      if (wsActive || !connecting)
        return;
      console.warn('[WS] 握手超时，强制断开重排重连');
      try {
        socket?.close({});
      }
      catch { /* ignore */ }
      socket = null;
      connecting = false;
      scheduleReconnect();
    }, HANDSHAKE_TIMEOUT);

    socket.onOpen(() => {
      console.warn('[WS] Connected');
      connecting = false;
      clearHandshake();
      lastDataOkAt = Date.now(); // onOpen 后 init 消息马上到, 这里同步一次也无妨
      wsActive = true;
      stopPolling();
      startPing();
      setDebugWsConnected(true); // 调试诊断条（调试模式关闭时仅写内存，零副作用）
      // WS 建连后同步一次设备元信息（名称/连接文案/信号强度），避免健康 WS 路径下一直停在「等待连接」
      refreshDeviceMeta();
    });

    socket.onMessage((res: { data: string | ArrayBuffer }) => {
      lastDataOkAt = Date.now();
      try {
        const msg: WsMessage = JSON.parse(res.data as string);
        recordDebugMessage(msg.status || msg.to);
        switch (msg.type) {
          case 'init':
            if (msg.status) {
              applyStatus(msg.status);
              durationSec.value = msg.durationSec || 0;
            }
            // 连接瞬间同步设备真实监听状态（多 App 引用计数下，晚入的 App
            // 可能是别人开着监听，初始 false 会显示错）
            if (msg.listening !== undefined)
              listening.value = msg.listening;
            // 建连即对齐设备级哭声总闸服务端真值（v1.1.38）
            applyRemoteCryAlert(msg.cryAlertEnabled);
            break;
          case 'deviceSettings':
            // 所有者改总闸的实时广播：本机偏好即时跟进（v1.1.38）
            applyRemoteCryAlert(msg.cryAlertEnabled);
            break;
          case 'statusChange':
            if (msg.to) {
              notifyOnCryTransition(msg.to, msg.debug);
              durationSec.value = 0;
              applyStatus(msg.to);
            }
            break;
          case 'volume':
            // volume 帧不走调试高频通知通路（只有 statusChange 帧携带 debug 标记），
            // 保持普通 cry 上升沿语义
            notifyOnCryTransition(msg.status);
            applyVolume(msg.rms || 0, msg.peak || 0, msg.status);
            break;
          case 'listenState':
            listening.value = !!msg.listening;
            break;
          case 'familyChanged':
            handleFamilyChanged(msg);
            break;
          case 'error':
            console.warn('[WS] server error:', msg.message);
            // server 拒绝（成员无权限）或设备离线丢指令时明确告知，别静默无效
            uni.showToast({ title: msg.message || '指令执行失败', icon: 'none' });
            break;
        }
      }
      catch { /* ignore malformed */ }
    });

    socket.onClose(() => {
      console.warn('[WS] Disconnected, falling back to polling');
      connecting = false;
      clearHandshake();
      wsActive = false;
      stopPing();
      startPolling();
      scheduleReconnect();
      setDebugWsConnected(false);
    });

    socket.onError((err: { errMsg?: string }) => {
      console.error('[WS] Error', err);
      connecting = false;
      clearHandshake();
      // Bug B 修法②：onError 只 close 不重连——若底层不发 onClose，重连链就断了。
      // close 保留（清底层句柄），追加显式重排
      try {
        socket?.close();
      }
      catch { /* ignore */ }
      wsActive = false;
      scheduleReconnect();
      setDebugWsConnected(false);
    });
  }

  /**
   * 应用层心跳（server handler 已有 ping→pong 回执）：静默连接会被 NAT/doze
   * 掐断且不发 FIN，App 收不到 onClose——定时发 ping 触发底层错误让断线尽快
   * 显形，走既有重连逻辑。与 server 端 30s isAlive 清扫互为补充。
   *
   * 同一定时器顺带上报保活活性（pingKeepAlive）：前台服务据此判断 JS 是否真的
   * 还在跑，断线时停止上报 → 90s 后常驻通知改写为「监护已中断」，杜绝幽灵态。
   */
  function startPing() {
    stopPing();
    pingKeepAlive();
    pingTimer = setInterval(() => {
      if (!wsActive)
        return;
      try {
        socket?.send({ data: JSON.stringify({ type: 'ping' }) });
      }
      catch { /* 发送失败由 onClose/onError 驱动重连 */ }
      pingKeepAlive();
    }, WS_PING_INTERVAL);
  }

  function stopPing() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer)
      clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      // 先自清句柄: 守卫靠 reconnectTimer 是否为空判断重连链是否还活着
      reconnectTimer = null;
      if (!wsActive)
        connectWs();
    }, RECONNECT_DELAY);
  }

  /**
   * 假在线守卫（Bug B 修法③，2026-11-25 扩展为数据新鲜度判据）：
   * 显形不再看「轮询是否在跑」——轮询跑着但全部失败时（手机断所有网），
   * refresh 的 catch 会把最后一次成功数据静默留在屏上，照样假在线。
   * 统一判据改为数据新鲜度 lastDataOkAt：WS 消息与轮询成功都刷新它，
   * 超 15s 无真值且屏上还是在线态 → 显形 offline + 兜底轮询 + 续命重连链。
   */
  function startWatchdog() {
    if (watchdogTimer)
      return;
    watchdogTimer = setInterval(() => {
      if (wsActive || connecting)
        return;
      const stale = lastDataOkAt > 0 && Date.now() - lastDataOkAt > STALE_OFFLINE_MS;
      if (stale && status.value.isOnline)
        applyStatus('offline');
      if (stale && !pollTimer)
        startPolling();
      if (!reconnectTimer)
        scheduleReconnect();
    }, WATCHDOG_INTERVAL);
  }

  function stopWatchdog() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function closeWs() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    clearHandshake();
    connecting = false;
    stopPing();
    if (socket) {
      try {
        socket.close();
      }
      catch { /* ignore */ }
      socket = null;
    }
    wsActive = false;
    // 主动关闭也同步调试诊断条连接态（onClose 回调不一定触发）
    setDebugWsConnected(false);
  }

  /**
   * 立即按最新 server 地址重连（加入/换绑后调用，不等 3s 自动重连）。
   * 顺带补启看门狗与本地计时：未登录态挂载时这些被跳过（方案 §4），
   * 弹框内加入成功（不 reLaunch）后由本方法把全套栈拉起来（内部有去重守卫）
   */
  function reconnect() {
    // 无身份不连（未登录/未加入时调用方多为空态页面，直接跳过避免注定被拒的握手）
    if (getFamilyRole() === 'none')
      return;
    closeWs();
    stopPolling();
    connectWs();
    startWatchdog();
    startLocalTimer();
  }

  /**
   * 页面回前台时调用（Bug B 修法④）：WS 不在健康态就立即重连，
   * 覆盖锁屏/切后台回来的场景。健康连接不受影响（wsActive 守卫）
   */
  function ensureAlive() {
    if (!wsActive && !connecting)
      reconnect();
  }

  /* -------------------- 指令下发（App → server 中继 → 设备） -------------------- */

  /**
   * 发送监听开关指令。2026-11-19 语义：监听是设备端 NVS 持久偏好，开关写
   * 设备闪存，重启仍生效，不随 App 在线启停（server 原样透传给设备）。
   * 乐观置位给即时反馈，最终以设备 listenState 回执 / init 为准。
   */
  function sendCmd(cmd: 'listen_on' | 'listen_off') {
    if (!socket || !wsActive) {
      uni.showToast({ title: '连接未建立，请稍后再试', icon: 'none' });
      return false;
    }
    socket.send({ data: JSON.stringify({ type: 'cmd', cmd }) });
    listening.value = cmd === 'listen_on';
    return true;
  }

  /* -------------------- 轮询（WS 断开时兜底） -------------------- */

  let deviceMetaFetching = false;

  /** 拉取设备元信息（名称/连接文案/信号强度），不阻塞 WS 主链路 */
  function refreshDeviceMeta() {
    if (deviceMetaFetching || getFamilyRole() === 'none')
      return;
    deviceMetaFetching = true;
    fetchDevice()
      .then((d) => {
        if (!d)
          return;
        device.value = {
          ...d,
          isOnline: wsActive && status.value.status !== 'offline' ? true : d.isOnline,
        };
      })
      .catch(() => {})
      .finally(() => {
        deviceMetaFetching = false;
      });
  }

  async function refresh() {
    // 无身份不发受保护请求（方案 §4：未登录态不连 WS、不启轮询）
    if (getFamilyRole() === 'none')
      return;
    try {
      const [s, v, d] = await Promise.all([
        fetchBabyStatus().catch(() => null),
        fetchVolume().catch(() => null),
        fetchDevice().catch(() => null),
      ]);
      if (s || v || d) {
        // 任一通道拿到真值才算新鲜: 全失败(断网)时不更新, 交给守卫显形
        lastDataOkAt = Date.now();
      }
      if (s) {
        const prev = status.value.status;
        status.value = s;
        if (prev !== s.status)
          durationSec.value = s.durationSec;
      }
      if (v)
        volume.value = v;
      if (d)
        device.value = d;
    }
    catch { /* offline */ }
  }

  function startPolling() {
    if (pollTimer)
      return;
    refresh();
    pollTimer = setInterval(refresh, POLL_INTERVAL);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /* -------------------- 本地计时器 -------------------- */

  function startLocalTimer() {
    if (localTimer)
      return;
    localTimer = setInterval(() => {
      durationSec.value++;
    }, 1000);
  }

  function stopLocalTimer() {
    if (localTimer) {
      clearInterval(localTimer);
      localTimer = null;
    }
  }

  /* -------------------- 生命周期 -------------------- */

  // 设备离线 → 立即退出监听态（规范 12.3 逻辑，由 server 状态变化驱动）
  watch(() => status.value.status, (s) => {
    if (s === 'offline')
      listening.value = false;
  });

  onMounted(() => {
    // 无身份（未登录未加入，方案 §2.1 冷启动停在首页未登录态）不连 WS、
    // 不启轮询与看门狗；登录/加入后 reLaunch 重建页面时自然启动
    if (getFamilyRole() === 'none')
      return;
    connectWs();
    startWatchdog();
    startLocalTimer();
  });

  onBeforeUnmount(() => {
    closeWs();
    stopPolling();
    stopWatchdog();
    stopLocalTimer();
  });

  return {
    status: readonly(status),
    volume: readonly(volume),
    device: readonly(device),
    durationSec: readonly(durationSec),
    listening: readonly(listening),
    sendCmd,
    refresh,
    reconnect,
    ensureAlive,
  };
}
