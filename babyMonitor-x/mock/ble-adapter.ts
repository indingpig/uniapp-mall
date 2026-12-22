/**
 * WEB 端蓝牙适配器挂载点（模拟器）
 *
 * Phase 2 只迁入模拟器，未迁入旧版 Web Bluetooth 真实适配器（Phase 6 多端探索
 * 时再补）；当前 WEB 统一挂模拟器，让配对流程可在浏览器里完整走通。
 *
 * 模拟行为：扫描 0.6s/1.5s 后先后发现两台设备；30s 无停止则 onEnd；
 *          连接 0.6s 成功；写入 serverUrl 后 1.5s 推送 server_connected
 *          （WiFi 密码为空时推送 error，用于验证失败路径）。
 */
import {
  BLE_CHAR_DEVICE_INFO_UUID,
  BLE_CHAR_DEVICE_TOKEN_UUID,
  BLE_CHAR_SERVER_URL_UUID,
  BLE_CHAR_STATUS_UUID,
  BLE_CHAR_WIFI_PASS_UUID,
  BLE_CHAR_WIFI_SSID_UUID,
  BLE_SERVICE_UUID,
  DEVICE_NAME_PREFIX,
} from '@/constants/ble';
/** 真实 Web Bluetooth 适配器尚未迁入（Phase 6 多端探索时补） */
export const WEB_BLUETOOTH_SUPPORTED = false;

/** 当前 WEB 端统一挂模拟器，走假数据 */
export const BLE_MOCK_ENABLED = true;

export interface MockAdvertisement {
  deviceId: string;
  name: string;
  rssi: number;
}

const MOCK_DEVICES: MockAdvertisement[] = [
  { deviceId: 'mock-a3f2', name: 'BabyMonitor-A3F2', rssi: -52 },
  { deviceId: 'mock-cam02', name: 'BabyMonitor-Cam-02', rssi: -71 },
];

/* ---------- hex 编解码（与 useBLE 的写入协议一致） ---------- */
function hexToStr(hex: string): string {
  let str = '';
  for (let i = 0; i < hex.length; i += 2)
    str += String.fromCharCode(Number.parseInt(hex.substring(i, i + 2), 16));
  return str.replace(/\0/g, '');
}

function strToHex(str: string): string {
  let hex = '';
  for (let i = 0; i < str.length; i++)
    hex += str.charCodeAt(i).toString(16).padStart(2, '0');
  return hex;
}

/* ---------- 适配器 ---------- */
let adapterOpen = false;

export function openAdapter(): Promise<boolean> {
  return new Promise((resolve) => {
    setTimeout(() => {
      adapterOpen = true;
      resolve(true);
    }, 300);
  });
}

export function closeAdapter(): void {
  adapterOpen = false;
}

/* ---------- 扫描器 ---------- */
interface MockScanOptions {
  services: string[];
  namePrefix: string;
  onAdvertisement: (adv: MockAdvertisement) => void;
  onError: (err: { errMsg: string }) => void;
  timeout: number;
  allowDuplicates: boolean;
  onEnd: () => void;
}

export interface MockScanner {
  startScan: (options: MockScanOptions) => void;
  stopScan: () => void;
}

let activeScanTimers: ReturnType<typeof setTimeout>[] = [];

export function createScanner(): MockScanner {
  return {
    startScan(options: MockScanOptions) {
      activeScanTimers = [];
      let ended = false;
      const finish = () => {
        if (ended)
          return;
        ended = true;
        activeScanTimers.forEach(t => clearTimeout(t));
        activeScanTimers = [];
        options.onEnd();
      };
      MOCK_DEVICES.forEach((dev, i) => {
        const t = setTimeout(() => {
          if (ended || adapterOpen === false)
            return;
          if (!dev.name.startsWith(options.namePrefix || DEVICE_NAME_PREFIX))
            return;
          options.onAdvertisement({ ...dev });
        }, 600 + i * 900);
        activeScanTimers.push(t);
      });
      const endTimer = setTimeout(finish, options.timeout || 30000);
      activeScanTimers.push(endTimer);
    },
    stopScan() {
      activeScanTimers.forEach(t => clearTimeout(t));
      activeScanTimers = [];
    },
  };
}

/* ---------- 外设（连接 / 服务发现 / 写入 / 状态通知） ---------- */
interface MockCharRef {
  serviceUuid: string;
  characterUuid: string;
}

export function characteristicOf(serviceUuid: string, characterUuid: string): MockCharRef {
  return { serviceUuid, characterUuid };
}

export function createPeripheral(_deviceId: string) {
  let _stateHandler: ((state: number) => void) | null = null;
  let statusHandler: ((hex: string) => void) | null = null;
  const creds = { ssid: '', pass: '', url: '' };

  return {
    connect: () => new Promise<void>(resolve => setTimeout(resolve, 600)),
    disconnect: () => {
      _stateHandler = null;
      statusHandler = null;
    },
    onStateChange: (cb: (state: number) => void) => {
      _stateHandler = cb;
    },
    discoverServices: (cb: (serviceUuid: string, characterUuid: string, props: number) => void) => {
      // 返回与 constants/ble 一致的 UUID，保证 matchUUID 命中
      const chars = [
        BLE_CHAR_WIFI_SSID_UUID,
        BLE_CHAR_WIFI_PASS_UUID,
        BLE_CHAR_SERVER_URL_UUID,
        BLE_CHAR_STATUS_UUID,
        BLE_CHAR_DEVICE_INFO_UUID,
        BLE_CHAR_DEVICE_TOKEN_UUID,
      ];
      chars.forEach(c => cb(BLE_SERVICE_UUID, c, 8));
      return Promise.resolve();
    },
    observe: (_ref: MockCharRef, handlers: { onValue: (v: string) => void; onSuccess?: (() => void) | null; onError: (e: { errMsg: string }) => void }) => {
      statusHandler = handlers.onValue;
      void handlers.onError;
      // 对齐真实插件语义: 订阅是异步的, 成功才回调 onSuccess（调用方等它再触发扫描）
      setTimeout(() => handlers.onSuccess?.(), 150);
    },
    // 仅 DeviceInfo 有读语义: 假数据带局域网 IP, 采集页自动寻址流程可在浏览器走通
    read: (ref: MockCharRef) => new Promise<string>((resolve) => {
      if (ref.characterUuid === BLE_CHAR_DEVICE_INFO_UUID) {
        resolve(strToHex(JSON.stringify({ name: 'BabyMonitor-A3F2', version: '1.0', ip: '192.168.1.231', has_wifi: true })));
        return;
      }
      resolve('');
    }),
    write: (ref: MockCharRef, value: string, _type: number) => new Promise<void>((resolve) => {
      const text = hexToStr(value);
      if (ref.characterUuid === BLE_CHAR_WIFI_SSID_UUID)
        creds.ssid = text;
      if (ref.characterUuid === BLE_CHAR_WIFI_PASS_UUID)
        creds.pass = text;
      if (ref.characterUuid === BLE_CHAR_SERVER_URL_UUID) {
        creds.url = text;
        // 写入前捕获凭据状态（与固件「沿用当前 WiFi」判定同口径）：
        //   ssid/pass 全空 = 沿用当前 WiFi（先报 wifi_connected 再报 server_connected）
        //   有 ssid 无 pass = 密码为空错误；其余 = 直接连上服务器
        const reuseWifi = creds.ssid === '' && creds.pass === '';
        const missingPass = creds.ssid !== '' && creds.pass === '';
        // 模拟设备拿到凭证后连接服务器：1.5s 后通过 Status 通知结果
        setTimeout(() => {
          if (!statusHandler)
            return;
          if (reuseWifi) {
            statusHandler(strToHex('wifi_connected'));
            setTimeout(() => {
              if (statusHandler)
                statusHandler(strToHex('server_connected'));
            }, 600);
            return;
          }
          if (missingPass)
            statusHandler(strToHex('error:wifi 密码不能为空'));
          else
            statusHandler(strToHex('server_connected'));
        }, 1500);
        // 服务器地址写入即凭据交付完成，清空暂存（与固件语义一致）
        creds.ssid = '';
        creds.pass = '';
      }
      setTimeout(resolve, 150);
    }),
  };
}

/* ---------- 运行时挂载 ----------
 * useBLE 通过裸调用这些名字（APP 端由 bin-bluetooth import 提供，WEB 端
 * 该 import 被条件编译剥离后解析到全局）——此处统一挂模拟实现。
 */
const g = globalThis as unknown as Record<string, unknown>;
g.openAdapter = openAdapter;
g.closeAdapter = closeAdapter;
g.createScanner = createScanner;
g.createPeripheral = createPeripheral;
g.characteristicOf = characteristicOf;
