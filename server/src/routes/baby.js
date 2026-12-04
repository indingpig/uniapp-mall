import { Router } from 'express';
import { ok, ApiError } from '../services/errors.js';
import { requireFamilyToken } from '../services/auth.js';
import { getAvailableUpdate, getOtaState, isBusy as otaIsBusy, markTriggered } from '../services/otaStore.js';

export function createBabyRoutes(detector, dataStore, familyStore, wsBridge = {}) {
  const router = Router();

  const STATUS_META = {
    sleeping: { text: '正在睡觉', iconKey: 'face-cry', iconColor: '#7ea279' },
    awake: { text: '醒着', iconKey: 'face-cry', iconColor: '#d8896a' },
    crying: { text: '正在哭泣', iconKey: 'face-cry', iconColor: '#e25c3c' },
    playing: { text: '正在玩耍', iconKey: 'face-cry', iconColor: '#5b9bd5' },
    offline: { text: '设备离线', iconKey: 'face-cry', iconColor: '#999999' },
  };

  /** RSSI dBm → 信号格数 (App 端 4 格显示)；无遥测数据时调用方回退默认值 */
  function rssiToBars(rssi) {
    if (rssi >= -60) return 4;
    if (rssi >= -70) return 3;
    if (rssi >= -80) return 2;
    return 1;
  }

  /** 获取当前宝宝状态 */
  router.get('/status', (_req, res) => {
    const meta = STATUS_META[detector.status] || STATUS_META.offline;
    ok(res, {
      status: detector.status,
      statusText: meta.text,
      iconKey: meta.iconKey,
      iconColor: meta.iconColor,
      durationSec: detector.getDurationSec(),
      isOnline: detector.status !== 'offline',
      // 设备级哭声提醒总闸（v1.1.38）：KeepAliveService 壳轮询的原生告警门控只读消费
      cryAlertEnabled: familyStore ? familyStore.getDeviceSettings().cryAlertEnabled : true,
    });
  });

  /** 获取当前音量 */
  router.get('/volume', (_req, res) => {
    const recent = dataStore.getRecent(1);
    const record = recent[0];
    ok(res, {
      rms: record?.rms ?? 0,
      peak: record?.peak ?? 0,
      db: record ? Math.round(20 * Math.log10(Math.max(record.rms, 1))) : 0,
      timestamp: record?.time ?? Date.now(),
    });
  });

  /** 获取设备信息 (含 deviceInfo 遥测的 SSID/IP/RSSI 真数据, 2026-11-30；
   *  OTA 阶段 1 追加 fwVersion/firmwareUpdate/otaState——固件更新条数据源) */
  router.get('/device', (_req, res) => {
    const isOnline = detector.status !== 'offline';
    const meta = typeof wsBridge.getDeviceMeta === 'function' ? wsBridge.getDeviceMeta() : null;
    const hasMeta = isOnline && meta && (meta.ssid || meta.ip || meta.rssi !== null);
    const fwVersion = (isOnline && meta?.fwVersion) || '';
    // 仅「在线 && 设备已上报版本 && 存在更高版本」时给更新对象：
    // 旧固件不上报 fwVersion → 不误报升级条（方案 §3.2 约束）
    const update = isOnline && fwVersion ? getAvailableUpdate(fwVersion) : null;
    ok(res, {
      name: 'ESP32 婴儿监护器',
      connectionText: isOnline ? '已连接 · 正常' : '未连接',
      signalStrength: hasMeta && meta.rssi !== null ? rssiToBars(meta.rssi) : (isOnline ? 4 : 0),
      isOnline,
      ...(hasMeta ? { ssid: meta.ssid, ip: meta.ip, rssi: meta.rssi } : {}),
      ...(fwVersion ? { fwVersion } : {}),
      firmwareUpdate: update
        ? { version: update.version, notes: update.notes, size: update.size }
        : null,
      otaState: getOtaState(),
    });
  });

  /**
   * 远程开启设备配网窗口 (场景 C 在线一键换网)。仅所有者可调用：
   * 下发 open_provision 后设备开 5 分钟受信任 BLE 窗 (BLE_PROV_AUTO,
   * 提交须验 DEVICE_TOKEN)，App 引导跳转配对页「更换 Wi-Fi」模式
   */
  const ownerGuard = familyStore
    ? requireFamilyToken(familyStore, { requireOwner: true })
    : (_req, _res, next) => next();

  /** 设备级设置（设计规范 v1.1.38：05 页「哭声提醒」总闸）。
   *  读：owner/member 均可（外层 familyGuard 已挡匿名）；写：仅所有者 */
  router.get('/settings', (_req, res) => {
    ok(res, familyStore.getDeviceSettings());
  });

  // ===== 推送 Token 上报（阶段二 HMS 直连，方案-uts-keepalive独立进程 §3.4）=====

  /** 绑定本机当前会话的 HMS Push Token（owner/member 均可）。pushTokens 挂在
   *  会话记录上：登出/改密踢会话/移除成员/解散家庭时随会话一并消失，绝不给
   *  已吊销身份继续推送。token 做长度与字符集校验（HMS token 为 Base64-ish
   *  长串，字符集含 Base64 的 +/=），防注入与误传。 */
  router.post('/push-token', (req, res) => {
    const { vendor, token } = req.body || {};
    if (vendor !== 'huawei') {
      throw new ApiError(400, '暂仅支持 huawei 推送通道', 'BAD_VENDOR');
    }
    if (typeof token !== 'string' || token.length < 16 || token.length > 4096
      || !/^[A-Za-z0-9_:\-.+/=]+$/.test(token)) {
      throw new ApiError(400, 'token 格式不合法', 'BAD_TOKEN');
    }
    familyStore.setPushToken(req.get('x-family-token'), vendor, token);
    ok(res, { bound: true });
  });

  /** 解绑本机当前会话的推送 Token（本机关闭推送总闸/登出时主动调用；幂等） */
  router.delete('/push-token', (req, res) => {
    ok(res, { removed: familyStore.clearPushToken(req.get('x-family-token'), 'huawei') });
  });

  router.post('/settings', ownerGuard, (req, res) => {
    const { cryAlertEnabled } = req.body || {};
    if (typeof cryAlertEnabled !== 'boolean') {
      throw new ApiError(400, 'cryAlertEnabled 必须为布尔值');
    }
    const next = familyStore.updateDeviceSettings({ cryAlertEnabled });
    // 同步在线 App 端（v1.1.38）：后台本地通知的设备级门控立即生效，
    // 不坐等各端下次 onShow 拉取；wsBridge 缺省时静默跳过（无 WS 通道场景）
    wsBridge.notifyDeviceSettingsChanged?.({ cryAlertEnabled: next.cryAlertEnabled });
    ok(res, next);
  });

  router.post('/device/open-provision', ownerGuard, (_req, res) => {
    const sent = typeof wsBridge.sendCommandToEsp32 === 'function'
      && wsBridge.sendCommandToEsp32('open_provision');
    if (!sent) {
      throw new ApiError(
        503,
        '设备当前离线，请等待设备自动开启配网窗口或按住设备 BOOT 键 3 秒',
        'DEVICE_OFFLINE',
      );
    }
    ok(res, { sent: true, windowSec: 300 });
  });

  /** OTA 远程升级触发（方案 §3.2，阶段 1）。仅所有者；校验链：
   *  设备 WS 在线 → 存在更高版本 → 当前非升级中 → 经 WS 直发 ota_update
   *  （携带 version/size/sha256，不经 App 可透传的白名单）。
   *  在线判据用 isEsp32Connected 而非 detector.status：后者有开机 15s 假在线窗 */
  router.post('/ota/trigger', ownerGuard, (_req, res) => {
    const deviceOnline = typeof wsBridge.isEsp32Connected === 'function'
      ? wsBridge.isEsp32Connected()
      : false;
    if (!deviceOnline) {
      throw new ApiError(503, '设备当前离线，无法升级', 'DEVICE_OFFLINE');
    }
    const fwVersion = wsBridge.getDeviceMeta?.().fwVersion || '';
    const update = getAvailableUpdate(fwVersion);
    if (!update) {
      // 未部署固件 / 设备未上报版本 / 已是最新版本，同一业务码
      throw new ApiError(404, '当前没有可用的固件更新', 'NO_FIRMWARE_UPDATE');
    }
    if (otaIsBusy()) {
      throw new ApiError(409, '固件升级正在进行中，请稍候', 'OTA_IN_PROGRESS');
    }
    const sent = typeof wsBridge.sendOtaCommandToEsp32 === 'function'
      && wsBridge.sendOtaCommandToEsp32({ version: update.version, size: update.size, sha256: update.sha256 });
    if (!sent) {
      throw new ApiError(503, '设备当前离线，无法升级', 'DEVICE_OFFLINE');
    }
    markTriggered(update);
    ok(res, { accepted: true, version: update.version, size: update.size });
  });

  return router;
}
