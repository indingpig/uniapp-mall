import { CACHE_KEY } from '@/constants/cache';
import { showAppModal } from '@/utils/appModal';
import {
  isIgnoringBatteryOptimizations,
  isKeepAliveAvailable,
  isKeepAliveEnabled,
  requestIgnoreBatteryOptimizations,
} from '@/utils/keepalive';
import { hasLocalPairing } from '@/utils/storage';

let prompting = false;

/**
 * 电池优化白名单的首次自动引导（只打扰一次，由宿主页面 onShow 触发）。
 *
 * uni-app x 蒸汽模式规范：页面级生命周期 onShow 不挂在子组件内，
 * 改为导出纯异步检查函数，由主壳 `pages/home/index.uvue` 的 onShow 驱动。
 *
 * 触发条件（全部满足才弹）：Android 端 + 已配对 + 后台保活开着 + 未豁免 +
 * 本次安装还没提示过。用户点「暂不」也记为已提示，需要时可从设置页再进。
 */
export async function checkBatteryWhitelistPrompt(): Promise<void> {
  // #ifdef APP-ANDROID
  if (prompting)
    return;
  if (!isKeepAliveAvailable() || !isKeepAliveEnabled() || !hasLocalPairing())
    return;
  try {
    if (uni.getStorageSync(CACHE_KEY.BATTERY_PROMPT_DONE))
      return;
  }
  catch { /* 读不到就当作没提示过 */ }

  // 已豁免则无需引导
  if (isIgnoringBatteryOptimizations())
    return;

  prompting = true;
  try {
    const go = await showAppModal({
      title: '让监护在后台更稳定',
      content: '关闭本应用的电池优化，锁屏后监护连接才不容易被系统中断。点「去设置」后选择「允许」。',
      confirmText: '去设置',
      cancelText: '暂不',
    });
    // 「暂不」也记为已提示（避免监护 App 反复打扰）
    try {
      uni.setStorageSync(CACHE_KEY.BATTERY_PROMPT_DONE, true);
    }
    catch { /* 记不住最多再弹一次，不阻塞 */ }
    if (go)
      requestIgnoreBatteryOptimizations();
  }
  finally {
    prompting = false;
  }
  // #endif
}
