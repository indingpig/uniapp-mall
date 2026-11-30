import { Router } from 'express';
import { ok, ApiError } from '../services/errors.js';
import { requireFamilyToken } from '../services/auth.js';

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

  /** 获取设备信息 (含 deviceInfo 遥测的 SSID/IP/RSSI 真数据, 2026-11-30) */
  router.get('/device', (_req, res) => {
    const isOnline = detector.status !== 'offline';
    const meta = typeof wsBridge.getDeviceMeta === 'function' ? wsBridge.getDeviceMeta() : null;
    const hasMeta = isOnline && meta && (meta.ssid || meta.ip || meta.rssi !== null);
    ok(res, {
      name: 'ESP32 婴儿监护器',
      connectionText: isOnline ? '已连接 · 正常' : '未连接',
      signalStrength: hasMeta && meta.rssi !== null ? rssiToBars(meta.rssi) : (isOnline ? 4 : 0),
      isOnline,
      ...(hasMeta ? { ssid: meta.ssid, ip: meta.ip, rssi: meta.rssi } : {}),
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

  return router;
}
