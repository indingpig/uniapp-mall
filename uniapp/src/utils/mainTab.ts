import { readonly, ref } from 'vue';
import { CACHE_KEY } from '@/constants/cache';
import { resolveAppModal } from '@/utils/appModal';
import { getFamilyRole } from '@/utils/family';

/**
 * 主壳单页 Tab 的模块级状态（方案 §4）
 *
 * 4 个 Tab 从「原生多页 + uni.switchTab」改为「单页容器壳 + v-show」后，
 * 激活态不再由框架路由承载，改由本模块统一持有：
 * - 主壳 `pages/home/index.vue` 读 activeTab 决定渲染哪个面板；
 * - `CustomTabBar` 双向绑定 modelValue；
 * - 二级页（pairing / family-join-success 等）通过 navigateToMainTab 回主壳并指定目标 Tab。
 *
 * 风格与 utils/family.ts 一致：模块级 ref，零额外依赖、跨组件天然共享。
 */

export type MainTabKey = 'home' | 'history' | 'stats' | 'settings';

export const MAIN_TABS: readonly MainTabKey[] = ['home', 'history', 'stats', 'settings'];

/**
 * 一次性标记：下一次主壳 onLoad 是否保留当前 Tab。
 *
 * reLaunch 会重建主壳页，但 activeTabRef / visitedRef 是 **JS 模块级单例**，
 * 重建不会自动复位。仅当「确实是 navigateToMainTab 主动指定了目标 Tab」时才置位，
 * 其余 reLaunch（解除配对、登出、401 踢出等）都应回首页。
 * 必须声明在所有使用点之前（模块顶层先初始化，避免 TDZ）。
 */
let preserveTabOnNextLoad = false;

/** 当前激活 Tab */
const activeTabRef = ref<MainTabKey>('home');

/**
 * 已访问过的 Tab（懒挂载标记）：首访前不渲染，避免冷启动同时挂载 4 个重面板
 * （首页 WS + 统计图表 + 设置轮询）。
 */
const visitedRef = ref<Record<MainTabKey, boolean>>({
  home: true,
  history: false,
  stats: false,
  settings: false,
});

/**
 * 一次性下钻信号：统计页点柱 → 历史页定位该日；首页铃铛 → 历史页定位今天。
 * 用内存态替代原 CACHE_KEY.STATS_DRILL_DATE（storage 会跨进程残留，读后还得手动清）。
 */
const pendingHistoryDateRef = ref<string | null>(null);

/** 主壳只读状态 */
export function useMainTab() {
  return {
    activeTab: readonly(activeTabRef),
    visited: readonly(visitedRef),
  };
}

/** 当前激活 Tab（非响应式读，供逻辑判断用） */
export function getActiveMainTab(): MainTabKey {
  return activeTabRef.value;
}

/**
 * 切换主 Tab（供主壳与 TabBar 调用）。
 * @param tab 目标 Tab
 * @param opts 可选参数
 * @param opts.drillDate 传则先写入历史页定位信号（YYYY-MM-DD）
 * @returns 是否真的发生了切换
 */
export function switchMainTab(tab: MainTabKey, opts: { drillDate?: string } = {}): boolean {
  // 未登录态只允许停在首页（底栏此时本就隐藏，这里是兜底防线）
  if (tab !== 'home' && getFamilyRole() === 'none')
    return false;

  if (opts.drillDate)
    pendingHistoryDateRef.value = opts.drillDate;

  const changed = activeTabRef.value !== tab;
  // 与旧 AppModal 的 onHide 收口语义对齐：切 Tab 时自动关掉未完成的全局弹框，
  // 避免弹框 Promise 永久悬挂在用户看不见的面板上
  resolveAppModal(false);
  visitedRef.value[tab] = true;
  activeTabRef.value = tab;
  return changed;
}

/**
 * 供二级页调用的「回主壳并切 Tab」（替代原 uni.switchTab）。
 *
 * 三种页面栈情形：
 * 1. 栈底是主壳且深度 > 1（从二级页返回）：navigateBack 退栈——**保留主壳实例**，
 *    首页 WebSocket 不会断开重建（这是相比 reLaunch 的关键优势）；
 * 2. 已在主壳单页（深度 1）：直接切 Tab；
 * 3. 栈底不是主壳（深链冷启等）：兜底 reLaunch 重建。
 */
export function navigateToMainTab(tab: MainTabKey = 'home', opts: { drillDate?: string } = {}): void {
  switchMainTab(tab, opts);

  const pages = getCurrentPages();
  const bottomRoute = pages[0]?.route ?? '';
  const isShellAtBottom = bottomRoute === 'pages/home/index';

  if (isShellAtBottom && pages.length > 1) {
    uni.navigateBack({ delta: pages.length - 1 });
    return;
  }
  if (isShellAtBottom) {
    return; // 已在主壳，switchMainTab 已生效
  }
  // 兜底重建主壳：标记保留目标 Tab，避免 onLoad 把它复位回 'home'
  preserveTabOnNextLoad = true;
  uni.reLaunch({ url: '/pages/home/index' });
}

/**
 * 读取并清空历史页定位信号（供 HistoryTab 在激活时消费一次）。
 * 一次性语义：读到即清，避免下次切回历史页被旧信号再次拉扯日期。
 */
export function consumeHistoryDrillDate(): string | null {
  const date = pendingHistoryDateRef.value;
  pendingHistoryDateRef.value = null;
  return date;
}

/**
 * 登出/切换账号时复位：回到首页并清空其它 Tab 的已访问标记，
 * 让它们的 v-if 卸载重建，杜绝旧身份的内存缓存串影。
 */
export function resetMainTab(): void {
  preserveTabOnNextLoad = false;
  activeTabRef.value = 'home';
  visitedRef.value = { home: true, history: false, stats: false, settings: false };
  pendingHistoryDateRef.value = null;
}

/**
 * 主壳 onLoad 时调用（只有冷启动与 reLaunch 会触发；navigateBack 不会）。
 * 有一次性保留标记 → 保留目标 Tab；否则复位到首页并清空其它 Tab 的缓存。
 *
 * 为什么需要这段：从「设置」Tab 进 device-detail 解除配对后执行
 * uni.reLaunch('/pages/home/index')，此时 familyRole 未变、watch(familyRole) 不触发，
 * 若不显式复位，用户会被错误地送回「设置」页而不是首页。
 */
export function onMainShellLoad(): void {
  if (preserveTabOnNextLoad) {
    preserveTabOnNextLoad = false;
    return; // 保留 navigateToMainTab 指定的目标 Tab
  }
  resetMainTab();
}

/** 兼容旧 storage 键的一次性兜底读（平移期平滑过渡用） */
export function consumeLegacyDrillDate(): string | null {
  const legacy = uni.getStorageSync(CACHE_KEY.STATS_DRILL_DATE) as string;
  if (!legacy)
    return null;
  uni.removeStorageSync(CACHE_KEY.STATS_DRILL_DATE);
  return legacy;
}
