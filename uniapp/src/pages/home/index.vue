<route lang="json">
{ "type": "home" }
</route>

<script setup lang="ts">
import type { MainTabKey } from '@/utils/mainTab';
import { onHide, onLoad, onShow } from '@dcloudio/uni-app';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppModal from '@/components/AppModal.vue';
import CustomTabBar from '@/components/CustomTabBar.vue';
import { useBackToBackground } from '@/hooks/useBackToBackground';
import { syncFamilyRole, useFamilyRole } from '@/utils/family';
import {
  getActiveMainTab,
  MAIN_TABS,
  onMainShellLoad,
  resetMainTab,
  switchMainTab,
  useMainTab,
} from '@/utils/mainTab';
import HistoryTab from '@/views/tabs/HistoryTab.vue';
import HomeTab from '@/views/tabs/HomeTab.vue';
import SettingsTab from '@/views/tabs/SettingsTab.vue';
import StatsTab from '@/views/tabs/StatsTab.vue';

/**
 * 单页 Tab 容器主壳（方案 §2）
 *
 * 为什么复用 pages/home/index 作主壳：全仓库 12 处 uni.reLaunch 与 vite.config
 * 的 homePage 都指向它，改造在这里改动面最小、兼容度最高（12 处 reLaunch 零改动生效）。
 *
 * 结构：
 * - 4 个 Tab 面板：HomeTab 首屏挂载（常驻保活 WebSocket）；其余首访懒挂载后 v-show 切换，
 *   「首访懒挂载」避免冷启动同时拉起统计图表与设置轮询。
 * - CustomTabBar 唯一常驻实例 → 真正的跨 Tab 一体动画（不再跨 WebView 重建）。
 * - AppModal 唯一挂载点：原 home 与 settings 各挂一份，合并后必须只剩一处，
 *   否则会渲染双层遮罩、双弹框。
 */
defineOptions({ name: 'MainShell' });

const { activeTab, visited } = useMainTab();
const familyRole = useFamilyRole();

// 页面可见性下发：子组件内的 onShow/onHide 无法响应 v-show 切换，统一由主壳驱动
const pageVisible = ref(true);
/** 首页面板引用：回前台时调用其 onAppResume 给 WS 续命 */
const homeTabRef = ref<InstanceType<typeof HomeTab> | null>(null);

const showTabBar = computed(() => familyRole.value !== 'none');

/* ================================================================== */
/*  内容区转场（方案 1B：双向交叉 · 方向微位移 + 淡入）                  */
/*                                                                     */
/*  与底栏水滴胶囊同向同频（~325ms）。关键约束（文档 §3.3.2 铁律）：      */
/*  - z-index / animation / will-change **只能挂在短暂的转场类上**；     */
/*    动作结束立即摘除，静止态严格为 display:block + transform:none，    */
/*    否则 HomeTab 内 position:fixed 的 .mask 会错位或被底栏压住。       */
/*  - 进场动画不用 forwards（结束后自然回到无 transform 的静止态）。     */
/*  - 后台态（主壳 pageVisible=false，如二级页 navigateToMainTab）或     */
/*    未登录复位时直接静默落位，避免与框架退栈动画叠层、露白。          */
/* ================================================================== */

type TransitionDir = 'forward' | 'backward';

const enteringTab = ref<MainTabKey | null>(null);
const leavingTab = ref<MainTabKey | null>(null);
const transitionDir = ref<TransitionDir>('forward');

/** 离场收口：160ms 动画 + 10ms 余量后回到 display:none */
const LEAVE_CLEAR_MS = 170;
/** 进场收口：240ms 动画 + 10ms 余量后摘除动画类，恢复无 transform/z-index 静止态 */
const ENTER_CLEAR_MS = 250;

let leaveTimer: ReturnType<typeof setTimeout> | null = null;
let enterTimer: ReturnType<typeof setTimeout> | null = null;

/** 清空转场态与定时器（高频连点 / 后台切 Tab / 卸载时都调用） */
function clearTransition() {
  if (leaveTimer) {
    clearTimeout(leaveTimer);
    leaveTimer = null;
  }
  if (enterTimer) {
    clearTimeout(enterTimer);
    enterTimer = null;
  }
  leavingTab.value = null;
  enteringTab.value = null;
}

watch(activeTab, (next, prev) => {
  // 冷启动首次挂载（prev 为空）与同 Tab 重复点击：不播转场
  if (!prev || next === prev)
    return;

  // 页面在后台（二级页 navigateToMainTab 后台切 Tab）或未登录复位：
  // 静默落位，避免与框架原生退栈动画叠层或露出未登录页滑移
  if (!pageVisible.value || familyRole.value === 'none') {
    clearTransition();
    return;
  }

  clearTransition();

  const nextIdx = MAIN_TABS.indexOf(next);
  const prevIdx = MAIN_TABS.indexOf(prev);
  transitionDir.value = nextIdx >= prevIdx ? 'forward' : 'backward';
  leavingTab.value = prev;
  enteringTab.value = next;

  leaveTimer = setTimeout(() => {
    leavingTab.value = null;
    leaveTimer = null;
  }, LEAVE_CLEAR_MS);
  enterTimer = setTimeout(() => {
    enteringTab.value = null;
    enterTimer = null;
  }, ENTER_CLEAR_MS);
});

/** 面板动态类：激活 / 离场 / 进场（按方向区分） */
function panelClass(key: MainTabKey) {
  const isActive = activeTab.value === key;
  const isLeaving = leavingTab.value === key;
  const isEntering = enteringTab.value === key;
  const dir = transitionDir.value;
  return {
    'tab-panel--active': isActive,
    'tab-panel--leaving': isLeaving,
    'tab-panel--enter-forward': isEntering && dir === 'forward',
    'tab-panel--enter-backward': isEntering && dir === 'backward',
    'tab-panel--leave-forward': isLeaving && dir === 'forward',
    'tab-panel--leave-backward': isLeaving && dir === 'backward',
  };
}

function onTabChange(key: MainTabKey) {
  switchMainTab(key);
}

// Android 硬件返回键：后台保活开启时退到后台而非退出 App（原 4 个 Tab 页各注册一次，现收敛为 1 处）
useBackToBackground();

/**
 * 主壳 onLoad：只有冷启动与 reLaunch 会触发（navigateBack 不会）。
 * 无一次性保留标记时复位到首页——修复「在设置 Tab 解除配对后 reLaunch
 * 仍被送回设置页」的问题（familyRole 未变时 watch(familyRole) 不触发）。
 */
onLoad(() => {
  onMainShellLoad();
});

onShow(() => {
  pageVisible.value = true;
  // 回前台同步家庭角色：登录/加入/退出后立即驱动底栏显隐与面板内容
  syncFamilyRole();
  // 无论停在哪个 Tab，回前台都要给首页 WS 续命（原多页版停在统计页回前台不触发）
  homeTabRef.value?.onAppResume?.();
});

onHide(() => {
  pageVisible.value = false;
  // 退后台即清转场：回前台时不应看到半截动画，也防定时器悬空
  clearTransition();
});

// 账号切换 / 登出：回到首页并卸载其它 Tab，杜绝旧身份的内存缓存串影
watch(familyRole, (role, prev) => {
  if (role === 'none' || role !== prev)
    resetMainTab();
});

// visited 的标记由 switchMainTab 内部完成（包含未登录拦截后的真实切换），
// 主壳只消费，不再二次写入——visited 是 readonly 投影。

onBeforeUnmount(() => {
  clearTransition();
});

defineExpose({ getActiveMainTab });
</script>

<template>
  <view class="shell">
    <!-- 4 个面板：HomeTab 常驻；其余 v-if 懒挂载。
         panelClass 同时负责「静止显隐」与「短暂转场类」，转场类用完即摘。 -->
    <view class="tab-panel" :class="panelClass('home')">
      <HomeTab ref="homeTabRef" :active="activeTab === 'home'" :page-visible="pageVisible" />
    </view>
    <view v-if="visited.history" class="tab-panel" :class="panelClass('history')">
      <HistoryTab :active="activeTab === 'history'" :page-visible="pageVisible" />
    </view>
    <view v-if="visited.stats" class="tab-panel" :class="panelClass('stats')">
      <StatsTab :active="activeTab === 'stats'" :page-visible="pageVisible" />
    </view>
    <view v-if="visited.settings" class="tab-panel" :class="panelClass('settings')">
      <SettingsTab :active="activeTab === 'settings'" :page-visible="pageVisible" />
    </view>

    <!-- 唯一底栏实例 -->
    <CustomTabBar v-if="showTabBar" :model-value="activeTab" @change="onTabChange" />

    <!-- 唯一全局弹框渲染点 -->
    <AppModal />
  </view>
</template>

<style lang="scss">
/* 小程序根元素 — 100vh 在小程序中不准确，用 100% 继承 */
page {
  height: 100%;
}
</style>

<style lang="scss" scoped>
.shell {
  position: relative; // 锁住 .tab-panel 的定位包含块（tab-panel 为 absolute）
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background-color: $color-bg; // 双面板交叉半透明期间防透底闪白
}

/**
 * 面板层：唯一一层高度链传递。
 *
 * **静止态绝不可有 transform / filter / will-change / z-index**——
 * 1. HomeTab 内部有 position: fixed 的加入家庭弹框遮罩（.mask），父级一旦有
 *    transform，fixed 会退化成相对本元素定位，遮罩直接错位；
 * 2. 静止态写死 z-index 会创建独立层叠上下文（低于底栏 z-index:50），
 *    导致 .mask 或面板内容被 <CustomTabBar /> 压住。
 * 因此 z-index / animation / will-change 只出现在下面这些**短暂**的转场类上，
 * 由 panelClass() 在 170ms / 250ms 后摘除。
 */
.tab-panel {
  position: absolute;
  // 展开 inset: 0（兼容旧版 Android WebView / iOS Safari 对 inset 简写的支持不全）
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  display: none;

  // 静止激活态：display:block，无 transform / z-index / will-change
  &--active {
    display: block;
  }

  // 离场旧页：压在下方、不可交互，170ms 后回 display:none
  &--leaving {
    display: block;
    pointer-events: none;
    z-index: 1;
    will-change: transform, opacity;
  }

  &--enter-forward {
    z-index: 2;
    will-change: transform, opacity;
    animation: tab-enter-forward 240ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  &--enter-backward {
    z-index: 2;
    will-change: transform, opacity;
    animation: tab-enter-backward 240ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  &--leave-forward {
    animation: tab-leave-forward 160ms cubic-bezier(0.4, 0, 1, 1) forwards;
  }

  &--leave-backward {
    animation: tab-leave-backward 160ms cubic-bezier(0.4, 0, 1, 1) forwards;
  }
}

/* 右切：新页自右轻滑进入 */
@keyframes tab-enter-forward {
  from {
    opacity: 0;
    transform: translate3d(28rpx, 0, 0);
  }

  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}

/* 左切：新页自左轻滑进入 */
@keyframes tab-enter-backward {
  from {
    opacity: 0;
    transform: translate3d(-28rpx, 0, 0);
  }

  to {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
}

/* 右切：旧页向左淡出 */
@keyframes tab-leave-forward {
  from {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }

  to {
    opacity: 0;
    transform: translate3d(-18rpx, 0, 0);
  }
}

/* 左切：旧页向右淡出 */
@keyframes tab-leave-backward {
  from {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }

  to {
    opacity: 0;
    transform: translate3d(18rpx, 0, 0);
  }
}
</style>
