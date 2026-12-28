import { CACHE_KEY } from '@/constants/cache';
import { clearHistoryCache } from '@/utils/historyCache';

export const storage = {
  set<T>(key: string, value: T): void {
    uni.setStorageSync(key, value);
  },
  get<T>(key: string): T | null {
    try {
      const value = uni.getStorageSync(key);
      /* 真机未命中的键返回空串 ''（不是 undefined），与 null 一并归一为 null：
         调用方统一用 `??`/`||` 兜底，不再区分各端的空值形态 */
      return value === '' || value === null || value === undefined ? null : value as T;
    }
    catch {
      /* 覆盖升级旧版 APK 若遇损坏缓存，优雅返回 null 避免启动白屏/闪退 */
      return null;
    }
  },
  remove(key: string): void {
    uni.removeStorageSync(key);
  },
  clear(): void {
    uni.clearStorageSync();
  },
};

/**
 * 安全读取本地对象缓存（兼容旧版 5+ Runtime → uni-app x 覆盖升级）：
 * - 已反序列化的普通对象直接返回；
 * - 若底层以 JSON 字符串形态存留，尝试 JSON.parse 恢复；
 * - 非对象、数组或损坏 JSON 统一返回 null，交由业务层优雅降级。
 */
export function readStorageObject(key: string): Record<string, unknown> | null {
  const raw = storage.get<unknown>(key);
  if (raw === null)
    return null;
  if (typeof raw === 'object' && !Array.isArray(raw))
    return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          return parsed as Record<string, unknown>;
      }
      catch {
        return null;
      }
    }
  }
  return null;
}

/** 是否存在本地配对/加入记录（首页/设置等空态与设备卡门控的统一口径） */
export function hasLocalPairing(): boolean {
  const paired = readStorageObject(CACHE_KEY.PAIRED_DEVICE);
  return !!(paired && typeof paired.name === 'string' && paired.name.length > 0);
}

/**
 * 清除本机的设备配对与服务器地址记录（设置页「删除设备」/ 设备详情页
 * 「解除配对」用，规范 5.5）。只删 App 端记录：设备 NVS 凭据不受影响
 * （恢复出厂只能走设备 BOOT 长按 10s 硬件手势）。server 侧家庭共享的
 * 解散由调用方经 /api/family DELETE 联动（E-14）。昵称跟随设备一并清除。
 * 固件「上次版本」缓存一并清理（离线展示随设备记录失效，规范 §5.10①）。
 */
export function clearPairingRecords(): void {
  uni.removeStorageSync(CACHE_KEY.PAIRED_DEVICE);
  uni.removeStorageSync(CACHE_KEY.PAIRED_SERVER_URL);
  uni.removeStorageSync(CACHE_KEY.DEVICE_NAME_OVERRIDE);
  uni.removeStorageSync(CACHE_KEY.LAST_FW_VERSION);
  /* 设备令牌是**设备所有权凭证**，解除配对/换账号后必须一并清除：
   * 留着它等于让下一个登录者（哪怕是只读 member）仍能对设备做局域网直推
   * 刷写（直推端点只认这把令牌，不校验家庭角色）。 */
  uni.removeStorageSync(CACHE_KEY.DEVICE_TOKEN);
  clearHistoryCache();
}
