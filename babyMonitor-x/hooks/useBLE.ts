// #ifndef WEB
import type { Advertisement } from '@/uni_modules/bin-bluetooth';
// #endif
import { onBeforeUnmount, ref } from 'vue';
import {
  BLE_CHAR_DEVICE_INFO_UUID,
  BLE_CHAR_DEVICE_TOKEN_UUID,
  BLE_CHAR_SERVER_URL_UUID,
  BLE_CHAR_STATUS_UUID,
  BLE_CHAR_WIFI_LIST_UUID,
  BLE_CHAR_WIFI_PASS_UUID,
  BLE_CHAR_WIFI_SSID_UUID,
  BLE_SERVICE_UUID,
  DEVICE_NAME_PREFIX,
} from '@/constants/ble';
import { CACHE_KEY } from '@/constants/cache';
import { clearHistoryCache } from '@/utils/historyCache';
// #ifndef WEB
import {
  characteristicOf,
  closeAdapter,
  createPeripheral,
  createScanner,
  openAdapter,
} from '@/uni_modules/bin-bluetooth';
// #endif
// 保活对齐入口：须在 #endif 之后（WEB 端也要用），且 @/uni_modules 按字母序恰在本块之前，排序与条件编译两不误
import { ensureKeepAliveSynced } from '@/utils/keepalive';
// #ifdef WEB
// WEB 无原生蓝牙插件：引入模拟器（运行时把 openAdapter 等实现挂到全局），让配对流程可在浏览器完整走通
import '@/mock/ble-adapter';

// #endif

export interface BLEDevice {
  deviceId: string;
  name: string;
  RSSI: number;
}

export interface WifiAp {
  ssid: string;
  rssi: number;
  auth: number; // 0 = 开放网络, 其余需要密码
}

interface PairedResult {
  success: boolean;
  message: string;
}

export function useBLE() {
  const scanning = ref(false);
  const devices = ref<BLEDevice[]>([]);
  const connectedDevice = ref<BLEDevice | null>(null);
  const statusText = ref('点击扫描查找设备');
  const paired = ref(false);
  /** 设备上报的错误码（error: 后缀，如 wifi_password），配对等待期用于提前失败并分级提示 */
  const provisionError = ref('');
  /** 最近一次设备状态通知（connecting_wifi/wifi_connected/…），配网超时时用于区分卡点 */
  const lastStatus = ref('');
  const deviceInfo = ref<Record<string, unknown>>({});
  const wifiList = ref<WifiAp[]>([]);
  const wifiScanning = ref(false);

  let scanner: ReturnType<typeof createScanner> | null = null;
  let peripheral: ReturnType<typeof createPeripheral> | null = null;
  let platformServiceUuid = '';
  const platformCharUuids = {
    wifiSSID: '',
    wifiPass: '',
    serverUrl: '',
    deviceToken: '',
    status: '',
    deviceInfo: '',
    wifiList: '',
  };

  /* ===================== 工具 ===================== */

  function sleep(ms: number): Promise<void> {
    return new Promise(r => setTimeout(r, ms));
  }

  /** 给 Promise 套超时：GATT 操作被底层丢弃时插件可能永远不回调，不能让调用方无限等 */
  function withTimeout<T>(p: Promise<T>, ms: number, msg = '操作超时'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(msg)), ms);
      p.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  function strToHex(str: string): string {
    let hex = '';
    for (let i = 0; i < str.length; i++) {
      hex += str.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return hex;
  }

  function hexToStr(hex: string): string {
    let str = '';
    for (let i = 0; i < hex.length; i += 2) {
      str += String.fromCharCode(Number.parseInt(hex.substring(i, i + 2), 16));
    }
    return str.replace(/\0/g, '');
  }

  /* WiFi 列表: notify 分片按 \n 分行重组, SSID 是 UTF-8 多字节, 手写解码 */
  function hexToBytes(hex: string): number[] {
    const bytes: number[] = [];
    for (let i = 0; i + 1 < hex.length; i += 2) {
      bytes.push(Number.parseInt(hex.substring(i, i + 2), 16));
    }
    return bytes;
  }

  function bytesToUtf8(bytes: number[]): string {
    let out = '';
    let i = 0;
    while (i < bytes.length) {
      const b = bytes[i];
      let len = 1;
      let cp = b;
      if (b >= 0xC0 && b < 0xE0) {
        len = 2;
        cp = b & 0x1F;
      }
      else if (b >= 0xE0 && b < 0xF0) {
        len = 3;
        cp = b & 0x0F;
      }
      else if (b >= 0xF0 && b < 0xF8) {
        len = 4;
        cp = b & 0x07;
      }
      else if (b >= 0x80) {
        out += '\uFFFD';
        i++;
        continue;
      }
      if (i + len > bytes.length) {
        out += '\uFFFD';
        break;
      }
      for (let k = 1; k < len; k++) cp = (cp << 6) | (bytes[i + k] & 0x3F);
      out += String.fromCodePoint(cp);
      i += len;
    }
    return out;
  }

  function matchUUID(platformUUIDs: string[], targetFull: string): string {
    // 统一去连字符再比较，兼容平台返回大写/无连字符形态
    const norm = (u: string) => u.toLowerCase().split('-').join('');
    const needle = norm(targetFull);
    const exact = platformUUIDs.find(u => norm(u) === needle);
    if (exact)
      return exact;
    const tail8 = needle.slice(-8);
    const byTail = platformUUIDs.find(u => norm(u).endsWith(tail8));
    if (byTail)
      return byTail;
    // 兜底仅对标准 16 位 UUID（0000xxxx-0000-1000-8000-00805f9b34fb）开放：
    // 自定义 128 位 UUID 共享同一 base（本项目 beb5483e-…），按短段 includes
    // 匹配会把「列表里缺失的特征值」错配到第一个特征值上（2026-11-28 实证：
    // EMUI GATT 缓存里没有 token 特征值，64 位令牌被写进 SSID，板子拿令牌
    // 当 WiFi 名连网）。缺失一律返回空串，由调用方跳过/降级，绝不猜。
    if (!needle.startsWith('0000'))
      return '';
    const short4 = needle.slice(4, 8);
    return platformUUIDs.find(u => norm(u).includes(short4)) || '';
  }

  /* ===================== 扫描 ===================== */

  async function startScan(): Promise<void> {
    devices.value = [];
    // 先置扫描中再等适配器：避免 await 窗口期内页面状态机误判为"扫描超时"
    scanning.value = true;

    const ok = await openAdapter();
    if (!ok) {
      scanning.value = false;
      statusText.value = '请开启手机蓝牙后再试';
      return;
    }
    statusText.value = '正在扫描设备...';
    scanner = createScanner();

    scanner.startScan({
      // 按 Service UUID 过滤 (改进点 1): 设备名可仿冒且 Android 广播名常截断漏扫,
      // 固件广播已带 BLE_SERVICE_UUID (ble_provision.cpp addServiceUUID)
      services: [BLE_SERVICE_UUID],
      namePrefix: DEVICE_NAME_PREFIX,
      onAdvertisement: (adv: Advertisement) => {
        const name = adv.name || '';
        if (name.startsWith(DEVICE_NAME_PREFIX)) {
          if (!devices.value.some((d: BLEDevice) => d.deviceId === adv.deviceId)) {
            devices.value.push({ deviceId: String(adv.deviceId), name, RSSI: Number(adv.rssi) });
            devices.value.sort((a: BLEDevice, b: BLEDevice) => b.RSSI - a.RSSI);
          }
        }
      },
      onError: (err) => {
        scanning.value = false;
        statusText.value = `扫描错误: ${err.errMsg}`;
      },
      timeout: 30000, // 设计规范 v1.1.13：扫描超时态按 30s 无结果判定
      allowDuplicates: false,
      onEnd: () => {
        scanning.value = false;
        if (devices.value.length === 0) {
          statusText.value = '未发现设备, 请确保 ESP32 已通电';
        }
      },
    });
  }

  function stopScan(): void {
    if (scanner) {
      scanner.stopScan();
      scanner = null;
    }
    scanning.value = false;
  }

  /* ===================== 连接 ===================== */

  async function connectDevice(device: BLEDevice, opts?: { skipNotify?: boolean }): Promise<BLEDevice> {
    statusText.value = `正在连接 ${device.name}...`;
    stopScan();

    if (peripheral) {
      peripheral.disconnect();
      peripheral = null;
    }

    peripheral = createPeripheral(device.deviceId);
    try {
      await withTimeout(peripheral.connect(), 15000, '连接设备超时，请重试');
      connectedDevice.value = device;

      // 连接状态监听
      peripheral.onStateChange((state) => {
        if (state === 0) { // BLE_STATE_DISCONNECTED
          statusText.value = '设备已断开';
          connectedDevice.value = null;
        }
      });

      await sleep(1000);
      statusText.value = '正在发现服务...';

      // 发现 services + characteristics
      const allChars: { serviceUuid: string; uuid: string; properties: number }[] = [];
      await withTimeout(
        peripheral.discoverServices((svcUuid, charUuid, props) => {
          allChars.push({ serviceUuid: svcUuid, uuid: charUuid, properties: props });
        }),
        10000,
        '发现设备服务超时，请重试',
      );

      platformServiceUuid = matchUUID([...new Set(allChars.map(c => c.serviceUuid))], BLE_SERVICE_UUID);
      if (!platformServiceUuid) {
        throw new Error('未找到配对服务, 请确认固件已正确烧录');
      }

      const charUUIDs = allChars.map(c => c.uuid);
      // 诊断日志：GATT 缓存排查的关键证据——缓存缺新特征值时，这里能看到发现列表缺谁
      console.warn('[BLE] 发现特征值:', JSON.stringify(charUUIDs));
      platformCharUuids.wifiSSID = matchUUID(charUUIDs, BLE_CHAR_WIFI_SSID_UUID);
      platformCharUuids.wifiPass = matchUUID(charUUIDs, BLE_CHAR_WIFI_PASS_UUID);
      platformCharUuids.serverUrl = matchUUID(charUUIDs, BLE_CHAR_SERVER_URL_UUID);
      // 设备令牌特征值: 旧固件没有, 缺失时跳过写入（server 未开鉴权时仍可用）
      platformCharUuids.deviceToken = matchUUID(charUUIDs, BLE_CHAR_DEVICE_TOKEN_UUID);
      platformCharUuids.status = matchUUID(charUUIDs, BLE_CHAR_STATUS_UUID);
      platformCharUuids.deviceInfo = matchUUID(charUUIDs, BLE_CHAR_DEVICE_INFO_UUID);
      // WiFi 列表特征值: 旧固件可能没有, 缺失时配对页回退手输 SSID
      platformCharUuids.wifiList = matchUUID(charUUIDs, BLE_CHAR_WIFI_LIST_UUID);
      console.warn('[BLE] UUID 映射结果:', JSON.stringify(platformCharUuids));

      // 诊断：手机发现到的特征值清单以上面两行为准。排查「某特征值发现不到」时，
      // 先与板子启动日志 `[BLE] GATT table (board side)` 对照——缺项在板子侧 = 固件没注册
      // （2026-11-28：令牌特征值因超出 createService 默认句柄上限 15 被协议栈静默丢弃，
      // 板子侧 handle=0；当时误判成手机缓存陈旧，白折腾一天）。两边都有、只有手机缺
      // 才是手机 GATT 缓存问题。别在 App 里做「解除配对清缓存」：EMUI 实测解绑不清
      // 缓存，只会把正常的配对关系弄丢
      if (!platformCharUuids.deviceToken) {
        console.warn('[BLE] 未发现设备令牌特征值（旧固件，或固件 GATT 表不完整）');
      }

      // 配对必需的写入特征值缺失 = 固件服务表不完整，明确失败，不带残缺映射继续
      if (!platformCharUuids.wifiSSID || !platformCharUuids.wifiPass || !platformCharUuids.serverUrl) {
        throw new Error('未发现完整配对服务，请确认固件已正确烧录');
      }

      if (!platformCharUuids.status) {
        throw new Error('未找到状态特征值, 请确认固件已正确烧录');
      }

      // 启用 Status 通知 (会写 CCCD 描述符)。observe 是 fire-and-forget, 描述符
      // 写在途时 Android「同一时刻只允许一个 GATT 操作」—— 紧跟的 read 会直接
      // return false (2026-11-16 真机 9020007)。采集页读 DeviceInfo 前先跳过订阅,
      // 见 opts.skipNotify; 配对流程无 read, 不受影响
      //
      // 必须套超时：enableNotify 现在要等 onSuccess/onError，而 Android GATT 在
      // CCCD 写在途时可能把请求**静默丢弃**（不回调、不报错，见 2026-12-05 实证），
      // 那时 connectDevice() 会永久挂死、配对页卡在"连接中…"。
      if (!opts?.skipNotify) {
        try {
          await withTimeout(enableNotify(), 5000, '订阅状态通知超时');
        }
        catch (e) {
          // 订阅失败不阻断连接流程：拿不到状态推送只影响进度提示，配对仍能继续
          console.warn('[BLE] Observe failed:', e);
        }
      }

      // 不读取设备信息 (避免 Android BLE 底层 read 失败导致崩溃)
      // 设备信息在配网成功后通过状态通知获取

      statusText.value = '已连接, 请填写 WiFi 信息';
      return device;
    }
    catch (e) {
      if (peripheral) {
        peripheral.disconnect();
        peripheral = null;
      }
      connectedDevice.value = null;
      throw e;
    }
  }

  /**
   * 订阅 Status 通知（返回 Promise：CCCD 写完成才 resolve）。
   *
   * 为什么要等：Android 同一时刻只允许一个 GATT 操作，CCCD 写在途时紧跟的
   * 读/写会被协议栈**静默丢弃**（2026-12-05 实证：writeCharacteristic 返回
   * true 却不产生 BTA_GATTC_API_WRITE_EVT）。配对页连上设备后立刻可能触发
   * startWifiScan()，不等这里完成就会与它的 CCCD 写入打架。
   * 订阅失败不 reject（非致命：只是拿不到状态推送），由调用方决定是否忽略。
   */
  function enableNotify(): Promise<void> {
    if (!peripheral || !platformCharUuids.status)
      return Promise.resolve();
    const ref = characteristicOf(platformServiceUuid, platformCharUuids.status);
    return new Promise<void>((resolve) => {
      peripheral!.observe(ref, {
        onValue: (hex: string) => {
          const raw = hexToStr(hex);
          console.warn('[BLE] Status:', raw);
          if (raw === 'server_connected') {
            paired.value = true;
            uni.setStorageSync(CACHE_KEY.PAIRED_DEVICE, { name: connectedDevice.value?.name ?? '' });
          }
          else if (raw.startsWith('error:')) {
            provisionError.value = raw.slice('error:'.length);
            statusText.value = `配对失败: ${raw.replace('error:', '')}`;
          }
          else {
            lastStatus.value = raw;
            statusText.value = `设备状态: ${raw}`;
          }
        },
        onSuccess: () => resolve(),
        onError: (err) => {
          console.warn('[BLE] Observe error:', err.errMsg);
          resolve(); // 订阅失败不阻塞主流程
        },
      });
    });
  }

  /* ===================== 读设备信息 (采集页自动寻址) ===================== */

  /**
   * 读取 DeviceInfo 特征值 (name/version/ip/has_wifi)。
   * 特征值无加密权限, 读取不触发配对; 需在 connectDevice 之后调用。
   * 固件在 WiFi 每次连上/重连时刷新 ip 字段, 采集页据此自动填直连地址
   * (Android 原生 socket 解析不了 babycry.local, IP 是唯一可靠的直连地址)。
   * 注意: 配对流程刻意不调它 —— 历史上 Android 底层 read 有崩溃案例, 只在
   * 采集页按需读取并经真机回归。
   */
  async function readDeviceInfo(): Promise<Record<string, unknown>> {
    if (!peripheral || !platformCharUuids.deviceInfo) {
      throw new Error('设备未连接或固件不含设备信息特征值');
    }
    try {
      const hex = await peripheral.read(characteristicOf(platformServiceUuid, platformCharUuids.deviceInfo));
      const info = JSON.parse(bytesToUtf8(hexToBytes(hex))) as Record<string, unknown>;
      deviceInfo.value = info;
      return info;
    }
    catch (e) {
      console.warn('[BLE] readDeviceInfo failed:', e);
      throw new Error('设备信息读取失败');
    }
  }

  /* ===================== WiFi 列表 (免手输 SSID) ===================== */

  let wifiListBuf: number[] = [];
  let wifiListTimer: ReturnType<typeof setTimeout> | null = null;

  function endWifiScan() {
    wifiScanning.value = false;
    if (wifiListTimer) {
      clearTimeout(wifiListTimer);
      wifiListTimer = null;
    }
  }

  function handleWifiListChunk(hex: string) {
    wifiListBuf.push(...hexToBytes(hex));
    // 逐行提取以 \n 结尾的完整行 (分片重组)
    let nl = wifiListBuf.indexOf(0x0A);
    while (nl >= 0) {
      const lineBytes = wifiListBuf.splice(0, nl + 1);
      lineBytes.pop();
      nl = wifiListBuf.indexOf(0x0A);
      if (lineBytes.length === 0)
        continue;
      const line = bytesToUtf8(lineBytes).trim();
      if (!line)
        continue;
      try {
        const obj = JSON.parse(line) as { ssid?: string; rssi?: number; auth?: number; done?: boolean; error?: string };
        if (obj.done) {
          endWifiScan();
          statusText.value = wifiList.value.length > 0
            ? `已获取 ${wifiList.value.length} 个 WiFi`
            : '未扫描到周边 WiFi, 请手输 WiFi 名称';
          return;
        }
        if (obj.error) {
          endWifiScan();
          statusText.value = obj.error === 'pairing_timeout'
            ? '未完成配对，请重试并在系统弹窗中确认'
            : '设备扫描 WiFi 失败, 请手输 WiFi 名称';
          return;
        }
        if (obj.ssid)
          wifiList.value.push({ ssid: obj.ssid, rssi: obj.rssi ?? -100, auth: obj.auth ?? 1 });
      }
      catch { /* 不完整或非 JSON 行, 跳过 */ }
    }
  }

  /**
   * 触发设备扫描周边 WiFi, 结果经 WIFI_LIST 特征值 notify 回来 (见 handleWifiListChunk)。
   * 旧固件无此特征值时抛错, 配对页回退手输 SSID。
   */
  async function startWifiScan(): Promise<void> {
    if (!peripheral || !connectedDevice.value)
      throw new Error('设备未连接');
    if (!platformCharUuids.wifiList)
      throw new Error('固件不含 WiFi 列表功能, 请手输 WiFi 名称');
    if (wifiScanning.value)
      return;

    wifiList.value = [];
    wifiListBuf = [];
    wifiScanning.value = true;
    statusText.value = '正在获取周边 WiFi 列表...';

    // 兜底: 首次要等用户在系统弹窗里确认配对, 给足 25s, 不永远转圈也不误判超时
    wifiListTimer = setTimeout(() => {
      if (!wifiScanning.value)
        return;
      endWifiScan();
      statusText.value = wifiList.value.length > 0
        ? `已获取 ${wifiList.value.length} 个 WiFi`
        : '获取 WiFi 列表超时（弹出配对框时请先确认）, 也可手输 WiFi 名称';
    }, 25000);

    const listRef = characteristicOf(platformServiceUuid, platformCharUuids.wifiList);
    // 关键: 触发扫描的写入必须等 CCCD 写完成 (onSuccess) 之后。
    // 固定 sleep 不够 —— Android 同一时刻只允许一个 GATT 操作, CCCD 写在途时
    // 紧跟着的 writeCharacteristic 返回 true 却被协议栈**静默丢弃**（不回调、
    // 不报错），板子收不到触发，App 只能干等超时（2026-12-05 真机实证：
    // writeDescriptor 与 writeCharacteristic 相差 166ms 仍被丢弃，
    // 日志里只有 CCCD 的 BTA_GATTC_API_WRITE_EVT，没有值写入的事件）
    const subscribed = new Promise<void>((resolve, reject) => {
      peripheral!.observe(listRef, {
        onValue: (hex: string) => handleWifiListChunk(hex),
        onSuccess: () => resolve(),
        onError: (err) => {
          console.warn('[BLE] WiFiList observe error:', err.errMsg);
          reject(new Error('订阅 WiFi 列表通知失败'));
        },
      });
    });

    /* 首次触发常会弹 Android 系统配对确认框，用户看清、点「配对」再走完
     * Just Works 加密往往要好几秒 —— 5s 会在用户还在看弹窗时就放弃，
     * 表现为「首次点刷新列表必失败、第二次才正常」。给到 15s（与底层
     * BLE_PAIR_WAIT_MS=20s 的上限保持同一量级，且不超出页面 25s 兜底）。 */
    const SUBSCRIBE_TIMEOUT_MS = 15000;
    try {
      await withTimeout(subscribed, SUBSCRIBE_TIMEOUT_MS, '订阅 WiFi 列表通知超时');
    }
    catch (e) {
      endWifiScan();
      throw e;
    }

    try {
      // 写入本身很快，但配对弹窗期同样是「等用户」：沿用同一超时口径
      await withTimeout(writeChar('WiFiList', platformCharUuids.wifiList, '1'), SUBSCRIBE_TIMEOUT_MS, '触发设备扫描失败');
    }
    catch (e) {
      endWifiScan();
      throw e;
    }
  }

  /* ===================== 写入凭据 ===================== */

  async function writeChar(charName: string, charId: string, value: string): Promise<void> {
    if (!peripheral)
      throw new Error('设备未连接');
    if (!charId)
      throw new Error(`${charName} 特征值未找到`);
    const ref = characteristicOf(platformServiceUuid, charId);
    await peripheral.write(ref, strToHex(value), 0); // 0 = withResponse
  }

  async function pair(
    ssid: string,
    password: string,
    serverUrl: string,
    deviceToken = '',
    opts?: { reuseWifi?: boolean },
  ): Promise<PairedResult> {
    if (!connectedDevice.value)
      return { success: false, message: '未连接设备' };
    // 重置上一次配对的状态（含 paired）：同页二次提交（如配对成功后「稍后再说」
    // 留在当前页再改服务器/令牌）时，残留的 paired=true 会让 waitForPairResult
    // 瞬间假成功（2026-11-29 复审修复）
    paired.value = false;
    provisionError.value = '';
    lastStatus.value = '';
    statusText.value = opts?.reuseWifi ? '正在更新服务器配置...' : '正在配网...';

    try {
      // 「沿用当前 WiFi」模式: 跳过 SSID/密码写入，固件只重读服务器地址并重连
      if (!opts?.reuseWifi) {
        await writeChar('SSID', platformCharUuids.wifiSSID, ssid);
        await sleep(200);
        await writeChar('Password', platformCharUuids.wifiPass, password);
        await sleep(200);
      }
      // 设备令牌必须在 Server URL **之前**写：固件把「收到 Server URL」当作
      // 凭据齐全的触发点，会立刻发起连接，令牌晚到这一轮就白连。
      if (deviceToken && platformCharUuids.deviceToken) {
        await writeChar('Device Token', platformCharUuids.deviceToken, deviceToken);
        await sleep(200);
      }
      await writeChar('Server URL', platformCharUuids.serverUrl, serverUrl);
      statusText.value = opts?.reuseWifi ? '固件已收到配置, 等待连服...' : '固件已收到凭证, 等待联网...';

      // 45s（原 30s）：wss 链路在 WiFi 连接后新增 SNTP 校时（首次 5-10s）+
      // TLS 握手（3-6s）两段耗时，30s 窗口在真机上被「板子实际连上、App 已判
      // 失败」踩线触发（2026-11-29 真机实证）。分层失败提示逻辑不受影响
      const success = await waitForPairResult(45000);
      if (success) {
        statusText.value = '配对成功！设备已联网';
        paired.value = true;
        uni.setStorageSync(CACHE_KEY.PAIRED_DEVICE, { name: connectedDevice.value?.name ?? '' });
        uni.setStorageSync(CACHE_KEY.PAIRED_SERVER_URL, serverUrl);
        // 服务器地址变更：清掉可能来自旧服务器的历史缓存
        clearHistoryCache();
        // 只缓存 SSID 供「沿用 WiFi/兜底预填」用，**绝不缓存 WiFi 密码**
        if (!opts?.reuseWifi)
          uni.setStorageSync(CACHE_KEY.PAIRED_WIFI_SSID, ssid);
        // 配对身份刚落盘，立即对齐保活（拉起前台服务 + 壳轮询配置），不等下次冷启
        ensureKeepAliveSynced();
        return { success: true, message: '配对成功' };
      }
      // 设备明确上报的错误码优先精确分流（2026-11-29 修复：原先只特判
      // wifi_password，server_auth/device_token 等被错报成 server_unreachable/timeout）
      if (provisionError.value === 'wifi_password') {
        statusText.value = 'WiFi 密码错误';
        return { success: false, message: 'wifi_password' };
      }
      if (provisionError.value === 'server_auth') {
        statusText.value = '设备令牌被服务器拒绝';
        return { success: false, message: 'server_auth' };
      }
      if (provisionError.value === 'device_token') {
        statusText.value = '设备令牌格式无效';
        return { success: false, message: 'device_token' };
      }
      if (provisionError.value === 'server_url') {
        statusText.value = '服务器地址无效';
        return { success: false, message: 'server_url' };
      }
      if (provisionError.value === 'provisioning_closed') {
        statusText.value = '设备配网窗口已关闭';
        return { success: false, message: 'provisioning_closed' };
      }
      if (provisionError.value === 'auth_required') {
        // 受信任窗 (BLE_PROV_AUTO) 提交被拒: 本连接内未写对 DEVICE_TOKEN
        statusText.value = '自动配网需验证设备令牌';
        return { success: false, message: 'auth_required' };
      }
      if (provisionError.value === 'ssid') {
        statusText.value = '设备未保存 WiFi，请输入 WiFi 信息';
        return { success: false, message: 'ssid' };
      }
      // 分层超时：按设备最后一次上报的状态区分卡点（server 没起 ≠ WiFi 连不上，提示语不同）
      if (lastStatus.value === 'wifi_connected') {
        statusText.value = 'WiFi 已连通, 服务器不可达';
        return { success: false, message: 'server_unreachable' };
      }
      if (lastStatus.value === 'connecting_wifi') {
        statusText.value = 'WiFi 连接失败, 请检查密码与信号';
        return { success: false, message: 'wifi_failed' };
      }
      statusText.value = '配对超时, 请重试';
      return { success: false, message: 'timeout' };
    }
    catch (e) {
      statusText.value = `写入失败: ${(e as Error).message}`;
      return { success: false, message: (e as Error).message };
    }
  }

  function waitForPairResult(timeout: number): Promise<boolean> {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        if (paired.value) {
          resolve(true);
          return;
        }
        if (provisionError.value) {
          resolve(false); // 设备明确报错（如 wifi_password），不必等满 30s
          return;
        }
        if (Date.now() - start > timeout) {
          resolve(false);
          return;
        }
        setTimeout(check, 500);
      };
      check();
    });
  }

  /* ===================== 清理 ===================== */

  function close(): void {
    endWifiScan();
    if (peripheral) {
      peripheral.disconnect();
      peripheral = null;
    }
    if (scanner) {
      scanner.stopScan();
      scanner = null;
    }
    scanning.value = false;
    connectedDevice.value = null;
    closeAdapter();
  }

  onBeforeUnmount(close);

  return {
    scanning,
    devices,
    connectedDevice,
    statusText,
    paired,
    deviceInfo,
    wifiList,
    wifiScanning,
    startScan,
    stopScan,
    connectDevice,
    readDeviceInfo,
    startWifiScan,
    pair,
    close,
  };
}
