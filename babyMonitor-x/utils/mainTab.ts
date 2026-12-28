import { readonly, ref } from 'vue';
import { CACHE_KEY } from '@/constants/cache';
import { resolveAppModal } from '@/utils/appModal';
import { resolveAppSheet } from '@/utils/appSheet';
import { getFamilyRole } from '@/utils/family';
import { clearHistoryCache } from '@/utils/historyCache';

/**
 * 主壳单页 Tab 的模块级状态（uni-app x 蒸汽模式版）
 *
 * 4 个 Tab 放在单页容器壳 `pages/home/index.uvue` 中按懒挂载 + 显隐切换：
 * - 主壳读 activeTab 决定渲染哪个面板；
 * - `CustomTabBar` 双向绑定 modelValue；
 * - 二级页通过 navigateToMainTab 回主壳并指定目标 Tab。
 */

export type MainTabKey = 'home' | 'history' | 'stats' | 'settings';

export const MAIN_TABS: readonly MainTabKey[] = ['home', 'history', 'stats', 'settings'];

/**
 * 一次性标记：下一次主壳 onLoad 是否保留当前 Tab。
 * 必须声明在所有使用点之前（模块顶层先初始化，避免 TDZ）。
 */
let preserveTabOnNextLoad = false;

/**
 * 退栈回主壳的待切 Tab（2026-12-28 蒸汽模式真机修复）：
 * 从二级页调用 navigateToMainTab 退栈时，主壳页面仍处于 onHide 后台暂停态。
 * 若在 navigateBack 之前直接改 activeTab，CustomTabBar 离场 Tab 的延迟 CSS
 * transition（opacity/color）会在后台 Activity 被丢弃，返回前台后该格卡在白底
 * 白字 + 灰标 opacity: 0（整格空白）。改为暂存到此，由主壳 onShow 回到前台后再切换。
 */
let pendingTabOnShow: { tab: MainTabKey; opts: { drillDate?: string } } | null = null;

/** 当前激活 Tab */
const activeTabRef = ref<MainTabKey>('home');

/** 已访问过的 Tab（懒挂载标记）：首访前不渲染，避免冷启动同时挂载 4 个重面板 */
const visitedRef = ref<Record<MainTabKey, boolean>>({
  home: true,
  history: false,
  stats: false,
  settings: false,
});

/** 一次性下钻信号：统计页点柱 → 历史页定位该日；首页铃铛 → 历史页定位今天 */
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

/** 规范化路由路径（兼容带或不带前导 `/` 的 getCurrentPages().route 返回值） */
export function normalizePageRoute(route?: string | null): string {
  return (route ?? '').replace(/^\/+/, '');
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
  // 切 Tab 时统一收口全局弹框与底部动作条（组件自身不再挂页面级 onHide）
  resolveAppModal(false);
  resolveAppSheet(-1);
  visitedRef.value[tab] = true;
  activeTabRef.value = tab;
  return changed;
}

/**
 * 供二级页调用的「回主壳并切 Tab」（替代 uni.switchTab）。
 *
 * 三种页面栈情形：
 * 1. 栈底是主壳且深度 > 1（从二级页返回）：navigateBack 退栈——保留主壳实例与首页 WS；
 * 2. 已在主壳单页（深度 1）：直接切 Tab；
 * 3. 栈底不是主壳（深链冷启等）：兜底 reLaunch 重建。
 */
export function navigateToMainTab(tab: MainTabKey = 'home', opts: { drillDate?: string } = {}): void {
  const pages = getCurrentPages();
  const first = pages && pages.length > 0 ? pages[0] : null;
  const bottomRoute = normalizePageRoute(
    first ? (first as unknown as { route?: string }).route : '',
  );
  const isShellAtBottom = bottomRoute === 'pages/home/index';

  if (isShellAtBottom && pages.length > 1) {
    // 退栈场景：先收口当前弹层，待主壳回到前台 onShow 再切 Tab，避开后台 Activity 丢帧卡空白
    resolveAppModal(false);
    resolveAppSheet(-1);
    pendingTabOnShow = { tab, opts };
    uni.navigateBack({ delta: pages.length - 1 });
    return;
  }
  if (isShellAtBottom) {
    pendingTabOnShow = null;
    switchMainTab(tab, opts);
    return;
  }
  // 兜底重建主壳：标记保留目标 Tab，避免 onLoad 把它复位回 'home'
  pendingTabOnShow = null;
  switchMainTab(tab, opts);
  preserveTabOnNextLoad = true;
  uni.reLaunch({ url: '/pages/home/index' });
}

/** 主壳 onShow 时消费退栈暂存的切 Tab 请求（此时宿主 Activity 已回到前台） */
export function onMainShellShow(): boolean {
  const pending = pendingTabOnShow;
  if (!pending)
    return false;
  pendingTabOnShow = null;
  return switchMainTab(pending.tab, pending.opts);
}

/** 读取并清空历史页定位信号（供 HistoryTab 在激活时消费一次） */
export function consumeHistoryDrillDate(): string | null {
  const date = pendingHistoryDateRef.value;
  pendingHistoryDateRef.value = null;
  return date;
}

/** 登出/切换账号时复位：回到首页并清空其它 Tab 的已访问标记 */
export function resetMainTab(): void {
  preserveTabOnNextLoad = false;
  pendingTabOnShow = null;
  activeTabRef.value = 'home';
  visitedRef.value = { home: true, history: false, stats: false, settings: false };
  pendingHistoryDateRef.value = null;
  clearHistoryCache();
}

/** 主壳 onLoad 时调用（冷启动与 reLaunch 触发；navigateBack 不触发） */
export function onMainShellLoad(): void {
  pendingTabOnShow = null;
  if (preserveTabOnNextLoad) {
    preserveTabOnNextLoad = false;
    return;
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
