# 方案：自定义 TabBar 单页容器壳与动画改良（方案 A）

> 适用项目：`uniapp/`（宝宝监护器跨端移动端，覆盖 Android / iOS / 鸿蒙 App、微信小程序、H5）  
> 状态：设计方案（待实施）  
> 基座影响：**纯前端改造，无原生插件或权限变动，无需重打自定义基座**

---

## 1. 背景与现状根因诊断

当前 4 个 Tab（首页 / 历史 / 统计 / 设置）采用原生多页 `uni.switchTab` 架构，通过 `src/layouts/tabbar.vue` 在每个 Tab 页各自挂载一份 `<CustomTabBar />`。为了在整页替换时「模拟」绿色高亮胶囊平滑移动，现实现（`src/components/CustomTabBar.vue`）使用了一套基于 `storage` 的三段式 FLIP 戏法：

1. **多页重建只能「假滑动」**：切 Tab 时 App 端切换独立 WebView，离页 `onHide` 把滑块 `opacity` 置 `0`，目标页 `onShow` 读 `TABBAR_PREV` → 关过渡瞬移旧位 → 双 `requestAnimationFrame`（或 80ms 兜底）→ 同时淡入并平移。肉眼体感是「闪隐 → 停顿几帧 → 淡入飘移」，整条底栏也会随 WebView 切换微闪。
2. **图标/文字变色与滑块错拍**：目标页首帧图标与文字即刻切为白色，此时绿胶囊还在旧位或透明态，造成目标 Tab 先在白底上「白字隐身 ~150ms」等胶囊滑到才显影；且直接切换 `<image :src>` 在小程序/真机偶发 1 帧白闪。
3. **400ms 去抖存在滑块永久隐身 Bug**：400ms 内快速连切（如 `首页 → 历史 → 首页`），切走时 `onHide` 置 `thumbShown = false`，切回时 `playFlip()` 被 `now - lastFlipAt < 400` 拦截提前返回，滑块直接消失。
4. **`TABBAR_PREV` 状态污染**：统计下钻、首页快捷跳转未写来源，且读取后未清除；从二级详情页 `navigateBack` 回到首页触发 `onShow` 时，底部胶囊会莫名重新滑一遍。

---

## 2. 目标架构：单页 Tab 容器壳

### 2.1 为什么复用 `/pages/home/index` 作主壳页

经全仓库检索：
- 4 个 Tab 页均**未使用** `onPullDownRefresh` / `onReachBottom` / `onPageScroll`，只用到 `onShow`（4 页）与 `onHide`（仅 `settings`）；
- 全仓库有 **12 处** `uni.reLaunch({ url: '/pages/home/index' })`（登录/注册/登出/401 踢出/解绑等）和 `vite.config.ts` 的 `homePage: 'pages/home/index'`；
- 全仓库 `uni.switchTab` 仅 **6 处**。

因此，**直接将 `src/pages/home/index.vue` 改造成单页 Tab 容器主壳**是改动面最小、兼容度最高的方案：12 处 `reLaunch` 与启动页配置全部零改动生效。

### 2.2 整体结构图

```mermaid
flowchart TD
    Shell["pages/home/index.vue（单页主壳）"]
    Shell -->|"activeTab & pageVisible"| H["views/tabs/HomeTab.vue（首屏挂载，常驻保活 WS）"]
    Shell -->|"v-if=visited.history & v-show"| HI["views/tabs/HistoryTab.vue（首访懒挂载）"]
    Shell -->|"v-if=visited.stats & v-show"| ST["views/tabs/StatsTab.vue（首访懒挂载）"]
    Shell -->|"v-if=visited.settings & v-show"| SE["views/tabs/SettingsTab.vue（首访懒挂载）"]
    Shell -->|"v-if=familyRole !== 'none'"| TB["components/CustomTabBar.vue（唯一常驻实例）"]
    Shell -->|"全局单例唯一挂载点"| Modal["components/AppModal.vue"]
    State["utils/mainTab.ts（模块级响应式状态）"] <--> Shell
    State <--> TB
    SubPages["二级页（pairing / family-join-success 等）"] -->|"navigateToMainTab()"| State
```

### 2.3 目录与文件规划

| 操作 | 路径 | 说明 |
|---|---|---|
| 新增 | `src/utils/mainTab.ts` | 模块级 Tab 状态、懒挂载标记、下钻信号、统一跳转收口 |
| 新增 | `src/views/tabs/HomeTab.vue` | 原 `pages/home/index.vue` 的业务内容（放 `views/` 避免被 `vite-plugin-uni-components` 自动全局注册） |
| 新增 | `src/views/tabs/HistoryTab.vue` | 原 `pages/history/index.vue` 的业务内容 |
| 新增 | `src/views/tabs/StatsTab.vue` | 原 `pages/stats/index.vue` 的业务内容 |
| 新增 | `src/views/tabs/SettingsTab.vue` | 原 `pages/settings/index.vue` 的业务内容 |
| 改造 | `src/pages/home/index.vue` | 精简为单页主壳：承载 4 个 Tab 面板 + `<CustomTabBar />` + `<AppModal />` + 统一 `onShow/onHide/useBackToBackground` |
| 改造 | `src/components/CustomTabBar.vue` | 彻底移除 storage/FLIP/双 rAF/去抖/hideTabBar，实现真正的常驻一体动画 |
| 删除 | `src/pages/history/`、`src/pages/stats/`、`src/pages/settings/` | 不再注册为独立页面（`vite-plugin-uni-pages` 自动从 `src/pages.json` 移除） |
| 删除 | `src/layouts/tabbar.vue` | 原 4 个 Tab 页是全仓库唯一使用者，移除后同步在 `vite.config.ts` 移除 `UniLayouts()` |
| 修改 | `pages.config.ts` | 移除 `tabBar` 配置段 |
| 清理 | `src/static/tabbar/*.png` | 原生 `tabBar` 占位图，全仓无其它引用，可一并清理减包 |
| 清理 | `src/constants/cache.ts` | 移除 `TABBAR_PREV`（下钻信号 `STATS_DRILL_DATE` 可同步迁入内存态 `mainTab.ts`） |
| 修改 | `src/pages/pairing/index.vue`、`src/pages/family-join-success/index.vue` | 替换 3 处 `uni.switchTab` 为 `navigateToMainTab('home')` |

---

## 3. 核心动画改良设计（`CustomTabBar.vue` · 水滴伸展收尾）

因为 `CustomTabBar` 变为**常驻唯一 DOM 实例**，滑块不再依赖跨页猜测起点。本方案采用**「水滴伸展收尾（Worm 液态拖拽）」**动效：往右切时右边缘先迅速伸出、左边缘慢半拍吸拢；往左切时左边缘先冲出、右边缘再追上收紧。跨 1 格灵动轻盈，跨 3 格（首页 ↔ 设置）会拉成一道圆角无畸变的绿色液带扫过中间两格再收进目标位。

### 3.1 动效拆分（零定时器、纯 CSS 驱动）

1. **全宽内轨道 + `left`/`right` 双边精准定位（`.tab-bar__track` + `.tab-bar__thumb`）**：
   - 在 `.tab-bar` 内建一层绝对定位内轨道 `.tab-bar__track`（`top: 12rpx; bottom: 12rpx; left: 12rpx; right: 12rpx; pointer-events: none;`），与 4 个 `flex-1` Tab 的可用宽度完全重合；
   - 在轨道内，第 `i` 个 Tab（`N = 4`）的起止坐标严格为：
     - `left = (i / N) * 100%`（`0% / 25% / 50% / 75%`）
     - `right = ((N - 1 - i) / N) * 100%`（`75% / 50% / 25% / 0%`）
   - 相比 `scaleX` 缩放拉伸，用 `left`/`right` 控制胶囊两端有两个显著优势：
     - **圆角零畸变**：`border-radius: 44rpx`（半高）在任意拉伸宽度下两端永远保持完美半圆；
     - **零定时器状态机**：不需要 `setTimeout` 复位形变，高频连点或中途反向时浏览器原生从当前插值坐标丝滑折返，绝不卡死。

2. **方向驱动的不对称边缘过渡（头先冲、尾后吸）**：
   - 监听 `activeIndex` 变化，记录移动方向 `dir: 'left' | 'right' | 'none'` 与跨格步数 `step = Math.abs(next - prev)`；
   - **前锋边缘**（移动方向那一侧）：`220ms cubic-bezier(0.22, 1, 0.36, 1) 0ms` —— 零延迟冲到目标格；
   - **追尾边缘**（出发方向那一侧）：`280ms cubic-bezier(0.4, 0, 0.2, 1)` + 动态延迟（跨 1 格 `45ms`，跨 2~3 格 `75ms`）—— 慢半拍吸拢，跨距越大拉带越流畅；
   - **首次挂载（`dir === 'none'`）**：`transition: none`，冷启动首屏直接稳稳落位，无多余首帧滑动。

3. **双层叠放图标 + 咬合式文字变色（彻底消除白底隐身与图标白闪）**：
   - **双层图标**：每个 Tab 在同一 `position: relative` 盒子内叠放两张预渲染的内联 data-URI SVG（`disabled` 灰图在下、`white` 白图在上，共 8 个极小内联图，零解码闪烁）：
     - **激活项**：白图 `opacity: 1`、灰图 `opacity: 0`，配合 `transition-delay: 50ms`（刚好在绿液带前锋扫进目标格时丝滑翻白），白图同步做 `scale(0.86 → 1.06 → 1)` 轻弹（`260ms`）；
     - **离去项**：配合 `transition-delay: 40ms`（刚好在绿液带尾巴开始撤离旧格时平滑退灰，不会出现绿胶囊还没撤、旧图标先糊成灰色的违和感）。
   - **文字同步**：`.tab__label` 使用 `transition: color 180ms ease`，激活态延迟 `50ms` 翻白、失活态延迟 `40ms` 退灰，与双层图标和液带扫过严丝合缝。
   - **按压反馈**：通过 `@touchstart` / `@touchend` / `@touchcancel` 记录 `pressingKey`（跨 Android / iOS / 小程序比 `:active` 更稳定），按下时该 Tab 内容微缩 `scale(0.92)`（`90ms ease`），松手立即回弹。

### 3.2 参考实现要点（`CustomTabBar.vue`）

```ts
// 核心状态（无 storage、无 rAF、无 400ms 去抖、无 hideTabBar、无形变定时器）
const props = defineProps<{
  modelValue: MainTabKey;
}>();
const emit = defineEmits<{
  'update:modelValue': [key: MainTabKey];
  'change': [key: MainTabKey];
}>();

const activeIndex = computed(() => Math.max(0, TABS.findIndex(t => t.key === props.modelValue)));
const pressingKey = ref<MainTabKey | null>(null);
/** 移动方向与步数：驱动 left/right 不对称过渡，实现「头先冲、尾后吸」液态拉伸 */
const moveDir = ref<'none' | 'left' | 'right'>('none');
const moveStep = ref(1);

watch(activeIndex, (next, prev) => {
  if (prev === undefined || next === prev)
    return;
  moveDir.value = next > prev ? 'right' : 'left';
  moveStep.value = Math.abs(next - prev);
});

const thumbStyle = computed(() => {
  const total = TABS.length;
  const idx = activeIndex.value;
  const left = `${(idx / total) * 100}%`;
  const right = `${((total - 1 - idx) / total) * 100}%`;

  if (moveDir.value === 'none') {
    return { left, right, transition: 'none' };
  }

  const tailDelay = moveStep.value >= 2 ? '75ms' : '45ms';
  const head = '220ms cubic-bezier(0.22, 1, 0.36, 1) 0ms';
  const tail = `280ms cubic-bezier(0.4, 0, 0.2, 1) ${tailDelay}`;

  // 往右切：right 边当先锋先冲、left 边慢半拍吸拢；往左切相反
  const transition = moveDir.value === 'right'
    ? `right ${head}, left ${tail}`
    : `left ${head}, right ${tail}`;

  return { left, right, transition };
});
```

```html
<template>
  <view class="tab-bar fixed flex items-center bg-card">
    <!-- 独立内轨道：与 4 个 flex-1 Tab 宽度严格对齐，left/right 百分比零 calc 误差 -->
    <view class="tab-bar__track">
      <view class="tab-bar__thumb" :style="thumbStyle" />
    </view>

    <view
      v-for="tab in TABS"
      :key="tab.key"
      class="tab flex-1 flex flex-col items-center justify-center"
      :class="{
        'tab--active': modelValue === tab.key,
        'tab--pressing': pressingKey === tab.key,
      }"
      @touchstart="pressingKey = tab.key"
      @touchend="pressingKey = null"
      @touchcancel="pressingKey = null"
      @tap="onTap(tab.key)"
    >
      <view class="tab__icon-wrap">
        <image class="tab__icon tab__icon--inactive" :src="getIcon(tab.icon, 'disabled')" mode="aspectFit" />
        <image class="tab__icon tab__icon--active" :src="getIcon(tab.icon, 'white')" mode="aspectFit" />
      </view>
      <text class="tab__label text-xs">{{ tab.label }}</text>
    </view>
  </view>
</template>
```

```scss
.tab-bar {
  left: 32rpx;
  right: 32rpx;
  bottom: calc(24rpx + env(safe-area-inset-bottom));
  height: 112rpx;
  border-radius: 56rpx;
  padding: 0 12rpx;
  box-shadow: $shadow-tabbar;
  // 高于页面普通浮层（z-10/z-20），低于全屏遮罩弹框（AppModal/join-dialog z-200）
  z-index: 50;
}

.tab-bar__track {
  position: absolute;
  top: 12rpx;
  bottom: 12rpx;
  left: 12rpx;
  right: 12rpx;
  pointer-events: none;
}

.tab-bar__thumb {
  position: absolute;
  top: 0;
  bottom: 0;
  border-radius: 44rpx; // 始终等于半高（88rpx / 2），任意拉伸宽度下两端圆角零畸变
  background-color: $color-primary;
  box-shadow: 0 8rpx 20rpx rgba(126, 162, 121, 0.35);
  will-change: left, right;
}

.tab {
  position: relative;
  height: 88rpx;
  border-radius: 44rpx;
  gap: 4rpx;
  transition: transform 90ms ease;

  &--pressing {
    transform: scale(0.92);
  }
}

.tab__icon-wrap {
  position: relative;
  width: 36rpx;
  height: 36rpx;
}

.tab__icon {
  position: absolute;
  inset: 0;
  width: 36rpx;
  height: 36rpx;
  transition: opacity 160ms ease 40ms, transform 240ms cubic-bezier(0.34, 1.4, 0.64, 1);

  &--inactive {
    opacity: 1;
  }

  &--active {
    opacity: 0;
    transform: scale(0.86);
  }
}

.tab__label {
  color: $color-disabled;
  transition: color 160ms ease 40ms;
}

.tab--active {
  .tab__icon--inactive {
    opacity: 0;
    transition: opacity 180ms ease 50ms;
  }

  .tab__icon--active {
    opacity: 1;
    transform: scale(1);
    transition: opacity 180ms ease 50ms, transform 260ms cubic-bezier(0.34, 1.4, 0.64, 1) 50ms;
  }

  .tab__label {
    color: $color-white;
    font-weight: 500;
    transition: color 180ms ease 50ms;
  }
}
```

### 3.3 内容区切换动效设计（方案 1B：双向交叉 · 方向微位移 + 淡入）

采用 Material 3 Shared-Axis 风格的**双向交叉方向微位移 + 淡入**，让内容区与底部水滴胶囊的方向和节奏（~325ms）同频呼应，同时跨多格（首页 ↔ 设置）直接直达、不闪过中间两页。

#### 3.3.1 动效参数与节奏

按 `MAIN_TABS` 索引顺序（`home=0 / history=1 / stats=2 / settings=3`）计算切换方向 `dir = nextIdx > prevIdx ? 'forward' : 'backward'`：

| 方向 | 离场旧页（`leaving`） | 进场新页（`entering`） |
|---|---|---|
| 向右切（`forward`） | `opacity: 1 → 0`，`translate3d(0 → -18rpx, 0, 0)`，`160ms cubic-bezier(0.4, 0, 1, 1)`，`forwards` | `opacity: 0 → 1`，`translate3d(28rpx → 0, 0, 0)`，`240ms cubic-bezier(0.22, 1, 0.36, 1)` |
| 向左切（`backward`） | `opacity: 1 → 0`，`translate3d(0 → 18rpx, 0, 0)`，`160ms cubic-bezier(0.4, 0, 1, 1)`，`forwards` | `opacity: 0 → 1`，`translate3d(-28rpx → 0, 0, 0)`，`240ms cubic-bezier(0.22, 1, 0.36, 1)` |

- 离场期间旧页挂 `pointer-events: none; z-index: 1;`（不可交互、压在下方），`170ms` 后立即清空 `leavingTab` 回到 `display: none` 释放渲染层；
- 进场期间新页挂 `z-index: 2;`，`250ms` 后立即清空 `enteringTab` 回到干净静止态。

#### 3.3.2 关键防踩坑约束（必须严格遵守）

1. **静止态严禁残留 `transform` 与 `z-index`（保 `HomeTab` 的 `fixed` 弹框）**：
   - `HomeTab` 内部有 `position: fixed; z-index: 200;` 的加入家庭弹框（`.mask`）。
   - 如果 `.tab-panel` 静止时残留任何 `transform`、`will-change: transform`，或写死 `z-index: 1/2`（创建低于底栏 `z-index: 50` 的独立层叠上下文），都会导致 `.mask` 定位错位或被 `<CustomTabBar />` 压住！
   - **铁律**：`z-index: 1/2`、`animation`、`will-change: transform, opacity` **只能挂在短暂的 `.tab-panel--enter-*` / `.tab-panel--leave-*` 动画类上**，且 `entering` 动画**不用 `forwards`**、动画结束（250ms）立刻移除这两个类，确保静止态 `.tab-panel--active` 严格为 `display: block; z-index: auto; transform: none;`。
2. **后台态 / 冷启动 / 未登录切回跳过动画**：
   - 冷启动首次挂载不触发 `watch(activeTab)`，首屏直接显现；
   - 二级页返回时若 `activeTab` 未变，不触发转场；
   - 若在二级页通过 `navigateToMainTab` 后台切 Tab（主壳此时 `pageVisible === false`），或登出切回未登录首屏（`familyRole === 'none'`），直接跳过面板交叉动画并清空残余态，避免与框架原生退栈动画叠层或露出未登录页滑移。
3. **高频连点与中途折返防叠层**：
   - 每次切换先 `clearTimeout(leaveTimer)` + `clearTimeout(enterTimer)`，再更新 `leavingTab = prev`、`enteringTab = next`、`transitionDir`；任何时刻最多只有 2 个面板在播放动画，其余面板保持 `display: none`。
   - 同一面板快速折返（`A → B → A`）时，A 的动画名从 `tab-leave-forward` 切换为 `tab-enter-backward`，CSS 引擎天然从头播放新动画，不卡死。
4. **防透底闪白**：`.shell` 显式加 `background-color: $color-bg;`，双面板交叉半透明期间底色一致、不透白。

#### 3.3.3 参考实现要点（`src/pages/home/index.vue`）

仅需在主壳 `pages/home/index.vue` 内增量接入，**4 个 Tab 子组件和 `CustomTabBar.vue` 零改动**：

```ts
import { onBeforeUnmount, ref, watch } from 'vue';
import { MAIN_TABS } from '@/utils/mainTab';

type TransitionDir = 'forward' | 'backward';

const enteringTab = ref<MainTabKey | null>(null);
const leavingTab = ref<MainTabKey | null>(null);
const transitionDir = ref<TransitionDir>('forward');

let leaveTimer: ReturnType<typeof setTimeout> | null = null;
let enterTimer: ReturnType<typeof setTimeout> | null = null;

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
  if (!prev || next === prev)
    return;
  // 页面在后台（如二级页 navigateToMainTab）或未登录态复位：直接静默落位，不播交叉动画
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

  // 离场 160ms → 170ms 收口回 display:none；进场 240ms → 250ms 移除动画类恢复无 transform/z-index 静止态
  leaveTimer = setTimeout(() => {
    leavingTab.value = null;
    leaveTimer = null;
  }, 170);
  enterTimer = setTimeout(() => {
    enteringTab.value = null;
    enterTimer = null;
  }, 250);
});

onHide(() => {
  pageVisible.value = false;
  clearTransition();
});

onBeforeUnmount(() => {
  clearTransition();
});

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
```

```html
<view class="tab-panel" :class="panelClass('home')">
  <HomeTab ref="homeTabRef" :active="activeTab === 'home'" :page-visible="pageVisible" />
</view>
<!-- history / stats / settings 同理绑定 :class="panelClass(key)" -->
```

```scss
.shell {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background-color: $color-bg; // 交叉半透明过渡期间防透底
}

.tab-panel {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  display: none;

  // 静止激活态：不设 z-index / transform / will-change，确保 HomeTab 内 fixed 弹框层级正常
  &--active {
    display: block;
  }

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
```

> **SCSS 写法自检（AGENTS.md 铁律）**：上面 `tab-enter-backward` 直接写 `-28rpx`（原生字面量合法，如用 `rpx()` 函数则必须写成 `rpx(-14)`，绝不可写 `-rpx(14)`）。推荐四处统一写原生 `28rpx` / `-28rpx` / `-18rpx` / `18rpx`，清晰且零误写风险。

---

## 4. 状态管理与生命周期设计（`src/utils/mainTab.ts`）

沿用项目 `src/utils/family.ts` 的模块级响应式风格（零额外依赖）：

```ts
export type MainTabKey = 'home' | 'history' | 'stats' | 'settings';

const activeTabRef = ref<MainTabKey>('home');
const visitedRef = ref<Record<MainTabKey, boolean>>({
  home: true,
  history: false,
  stats: false,
  settings: false,
});
/** 统计下钻 / 首页铃铛跳历史页的一次性目标日期（YYYY-MM-DD） */
const pendingHistoryDateRef = ref<string | null>(null);
```

### 4.1 统一对外 API

1. `useMainTab()`：暴露 `activeTab`（readonly ref）、`visited`（readonly ref）。
2. `switchMainTab(tab: MainTabKey, opts?: { drillDate?: string })`：
   - 未登录态（`getFamilyRole() === 'none'`）强制拦截非 `'home'` 切换；
   - 若传 `drillDate` 则先写入 `pendingHistoryDateRef`；
   - 切 Tab 前调用 `resolveAppModal(false)` 自动收口未关闭的全局弹框（延续原 `AppModal` 的 `onHide` 收口语义）；
   - 标记 `visitedRef.value[tab] = true` 并更新 `activeTabRef.value = tab`。
3. `navigateToMainTab(tab: MainTabKey = 'home', opts?: { drillDate?: string })`：供二级页调用（替代 `uni.switchTab`）：
   - 先执行 `switchMainTab(tab, opts)`；
   - 检查 `getCurrentPages()`：
     - 若页面栈首项就是 `pages/home/index` 且栈深度 > 1：调用 `uni.navigateBack({ delta: pages.length - 1 })`（丝滑退栈且**保留 `HomeTab` 的 WebSocket 连接不断开**）；
     - 若已在主壳页（栈深度 === 1 且当前是 `pages/home/index`）：直接返回；
     - 否则（深链冷启等无主壳栈底场景）：兜底 `uni.reLaunch({ url: '/pages/home/index' })`。
4. `resetMainTab()`：把 `activeTab` 复位为 `'home'`，并把 `visited` 重置为 `{ home: true, history: false, stats: false, settings: false }`（登出/切号/进入未登录态时调用，彻底卸载旧账号在其它 Tab 的内存缓存，防多账号数据串影）。
5. `consumeHistoryDrillDate(): string | null`：读取并清空 `pendingHistoryDateRef`（同时兼容兜底读一次 `CACHE_KEY.STATS_DRILL_DATE` 若需平滑过渡，改造完成后可直接移除该 storage key）。

### 4.2 页面生命周期到 Tab 激活态的映射

uni-app 中子组件内的 `onShow/onHide` 只监听所属页面，**不响应 `v-show` 切换**。因此统一改为由主壳 `pages/home/index.vue` 接管页面级钩子，向下驱动子面板：

| 机制 | 主壳 `pages/home/index.vue` | 子面板 `XxxTab.vue` |
|---|---|---|
| 页面可见性 | 维护 `pageVisible = ref(true)` + `pageShowSeq = ref(0)`；`onShow` 置 `true` 且 `pageShowSeq++`，`onHide` 置 `false` | 接收 `active: boolean` + `pageVisible: boolean`（`visible = computed(() => props.active && props.pageVisible)`） |
| 进入可见（原 `onShow`） | — | `watch(visible, (v) => { if (v) onTabShow(); else onTabHide(); }, { immediate: true })` |
| 返回键保活 | 唯一一处调用 `useBackToBackground()`（原 4 页重复注册减为 1 处） | 移除各自 `useBackToBackground()` |
| 后台回前台 WS 续命 | 监听 `pageShowSeq`（无论当前停在哪个 Tab，回前台均触发 `homeTabRef.value?.onAppResume()`） | `HomeTab` 暴露 `defineExpose({ onAppResume: ensureAlive })`，比原多页版更稳（原版停在统计页回前台不会触发首页 `ensureAlive`） |
| 账号切换隔离 | `watch(familyRole, (role, prev) => { if (role === 'none' || role !== prev) resetMainTab(); })` | 非首页 Tab 随 `v-if` 重置卸载重建，杜绝旧账号缓存残留 |
| 电池优化引导 | 仍在 `HomeTab` 中调用 `useBatteryWhitelistPrompt()`（首页必定挂载一次） | — |

各 Tab 面板的具体迁移动作核对：
- **`HomeTab`**：
  - `onTabShow`：重读 `hasLocalPairing()`、更新问候语、`syncFamilyRole()`、更新用户名/角色、`startEventTimer()`、`ensureAlive()`；
  - `onTabHide`：保持 WebSocket 连接与后台监护**不断开**（仅当需要省流量时可选暂停 `eventTimer`，或保持与原来 `switchTab` 一致的轻轮询）；
  - `goHistory` / `goHistoryToday` / `onBellTap` / `goSettings`：改为调用 `switchMainTab('history', { drillDate })` / `switchMainTab('settings')`。
- **`HistoryTab`**：
  - `onTabShow`：重读配对态、调用 `consumeHistoryDrillDate()` 计算 `dayOffset`、执行 `loadDay()`；
  - 切回 `HistoryTab` 时立即刷新当日数据，与原 `onShow` 语义一致。
- **`StatsTab`**：
  - `onTabShow`：重读配对态、执行 `loadPeriod()`；
  - `drillToDay()`：改为 `switchMainTab('history', { drillDate: d.date })`（底部胶囊同步从「统计」丝滑滑到「历史」）。
- **`SettingsTab`**：
  - `onTabShow`：`loadSettings()`、`hasPairedDevice`、`loadDevice()`、`refreshAccount()`、`startDevicePoll()`、刷新通知授权、`syncCryAlertFromServer()`、`refreshFamilyQuota()`、查前台服务状态；
  - `onTabHide` & `onBeforeUnmount`：立即 `stopDevicePoll()`（切到其他 Tab 或跳转二级页立刻停轮询，零浪费）。

---

## 5. 跨端布局、滚动与弹层防踩坑清单

1. **高度链与微信小程序 `virtualHost`（极重要）**
   - `utilities.scss` 已将 `html, body, uni-app, uni-page, uni-page-body` 锁死 `height: 100%; overflow: hidden;`，各页 `.page` 使用 `height: 100%; overflow-y: auto;` 收敛滚动。
   - **微信坑点**：微信小程序自定义组件默认会生成一层 `height: auto` 的自定义宿主节点，会直接截断 `.tab-panel { height: 100% }` 到内部 `.page { height: 100% }` 的高度链，导致 `HistoryTab` 的 `scroll-view` 撑爆屏幕、其余 Tab 的 `.sticky-top` 失效。
   - **解法**：4 个 Tab 组件（`HomeTab` / `HistoryTab` / `StatsTab` / `SettingsTab`）**必须声明**：
     ```ts
     defineOptions({
       options: {
         virtualHost: true,
         styleIsolation: 'shared',
       },
     });
     ```
     同时在主壳页外层 `.tab-panel` 设为 `width: 100%; height: 100%; overflow: hidden;`，由每个 Tab 内部的 `.page` 承担唯一一层滚动：
     - `HomeTab` / `StatsTab` / `SettingsTab`：`.page { height: 100%; overflow-y: auto; }`（单层滚动容器，`.sticky-top` 行为与原来完全一致）；
     - `HistoryTab`：`.page { height: 100%; overflow: hidden; display: flex; flex-direction: column; }`（注意把原来的 `height: 100vh` 改为 `height: 100%`，避免小程序 `100vh` 偏差）。
   - **主壳页补齐 `page { height: 100%; }`**（原 `home/index.vue` 与 `settings/index.vue` 均有此全局段，保留在主壳 `pages/home/index.vue` 即可，子组件内不再重复写非 scoped 的 `page {}` 规则）。

2. **`<AppModal />` 模块单例防重复挂载（极重要）**
   - 原 `home/index.vue` 和 `settings/index.vue` 各自挂了 `<AppModal />`；`AppModal` 绑定的是模块级单例 `appModalState`。
   - 合并到单页壳后，**必须从 `HomeTab.vue` 和 `SettingsTab.vue` 删除 `<AppModal />`**，只在主壳 `pages/home/index.vue` 顶层挂载**唯一一份** `<AppModal />`，避免同时渲染双遮罩与双弹框。

3. **底部留白与 TabBar 遮挡核对**
   - `HomeTab`（`.main` `padding-bottom: 200rpx`，未登录态 `.main--guest` `padding-bottom: 0`）、`HistoryTab`（`@include pb-safe(160rpx)`）、`StatsTab`（`padding-bottom: 160rpx`，建议同步用 `@include pb-safe(160rpx)` 补齐底部安全区）、`SettingsTab`（`.main` `padding-bottom: 160rpx`，同样建议走 `@include pb-safe(160rpx)`）。
   - `<CustomTabBar />` 自身使用 `position: fixed; bottom: calc(24rpx + env(safe-area-inset-bottom)); z-index: 50;`。

4. **二级页跳转全量核对（6 处 `uni.switchTab`）**

| 文件 | 原代码 | 改造后 |
|---|---|---|
| `HomeTab.vue`（原 `home/index.vue:650`） | `uni.switchTab({ url: '/pages/history/index' })` | `switchMainTab('history')`（`onBellTap` / `goHistoryToday` 直接传 `{ drillDate: fmtDateKey(Date.now()) }`） |
| `HomeTab.vue`（原 `home/index.vue:660`） | `uni.switchTab({ url: '/pages/settings/index' })` | `switchMainTab('settings')` |
| `StatsTab.vue`（原 `stats/index.vue:313`） | `uni.switchTab({ url: '/pages/history/index' })` | `switchMainTab('history', { drillDate: d.date })` |
| `pages/pairing/index.vue:293` | `uni.switchTab({ url: '/pages/home/index' })` | `navigateToMainTab('home')` |
| `pages/pairing/index.vue:457` | `uni.switchTab({ url: '/pages/home/index' })` | `navigateToMainTab('home')` |
| `pages/family-join-success/index.vue:30` | `uni.switchTab({ url: '/pages/home/index' })` | `navigateToMainTab('home')` |

其余 **12 处** `uni.reLaunch({ url: '/pages/home/index' })` 保持原样即可，且 `reLaunch` 会重建主壳并自动重置到 `'home'`。

---

## 6. 分步实施步骤

1. **建立状态与路由收口**：新增 `src/utils/mainTab.ts`，定义 `MainTabKey`、`useMainTab`、`switchMainTab`、`navigateToMainTab`、`resetMainTab`、`consumeHistoryDrillDate`。
2. **拆分 4 个 Tab 视图组件**：
   - 将原 4 个 Tab 页迁移到 `src/views/tabs/{Home,History,Stats,Settings}Tab.vue`；
   - 统一加上 `defineOptions({ options: { virtualHost: true, styleIsolation: 'shared' } })`；
   - 替换页面级 `onShow/onHide/useBackToBackground` 为 `props.active && props.pageVisible` 驱动；
   - 移除 `HomeTab` / `SettingsTab` 中的 `<AppModal />` 与非 scoped `page {}` 样式；
   - `HomeTab` 通过 `defineExpose({ onAppResume })` 暴露 WS 续命；`HistoryTab` 将 `.page` 的 `height: 100vh` 改为 `height: 100%`。
3. **重构 `src/components/CustomTabBar.vue`**：
   - 去掉 `uni.hideTabBar()`、`TABBAR_PREV`、双 rAF、400ms 去抖、`onShow`/`onHide`；
   - 实现「内轨道 `left`/`right` 方向不对称水滴伸展收尾 + 双层图标交叉淡入微弹 + 咬合式文字延迟变色 + 触摸按压回弹」（零定时器）。
4. **重写/增强 `src/pages/home/index.vue` 单页主壳**：
   - 保留 `<route lang="json">{ "type": "home" }</route>`（去掉 `"layout": "tabbar"`）；
   - 挂载 4 个 Tab 面板（`HomeTab` 常驻，其余 `v-if="visited[k]"` 懒挂载）、`<CustomTabBar v-if="familyRole !== 'none'" />`、唯一 `<AppModal />`；
   - 接入 **方案 1B（双向交叉方向微位移 + 淡入）**：`enteringTab` / `leavingTab` / `transitionDir` + 双定时器收口（离场 170ms / 进场 250ms），保证静止态无 `transform` / `z-index` 残留；
   - 统一挂 `useBackToBackground()`、页面 `onLoad/onShow/onHide`、角色变化 `resetMainTab()`。
5. **更新二级页与工程配置**：
   - 修改 `pairing/index.vue`、`family-join-success/index.vue` 的 3 处 `switchTab`；
   - 删除 `src/pages/history/`、`src/pages/stats/`、`src/pages/settings/`、`src/layouts/tabbar.vue`、`src/static/tabbar/`；
   - 移除 `pages.config.ts` 的 `tabBar` 节点；移除 `vite.config.ts` 的 `UniLayouts()`；移除 `src/constants/cache.ts` 的 `TABBAR_PREV`（及不再需要的 `STATS_DRILL_DATE`）。
6. **重新生成 `src/pages.json` 并过门禁**：
   - 运行 `pnpm run dev`（或 `pnpm run build`）触发 `vite-plugin-uni-pages` 重建 `src/pages.json`，确认首项为 `pages/home/index` 且无残留 `tabBar`；
   - 运行 `pnpm run lint && pnpm run type-check`。

---

## 7. 验证与回归清单

### 7.1 动画与交互体感（核心验收）
- [ ] **单次切换**：4 个 Tab 任意两两切换，底栏呈现「头先冲、尾后吸」的水滴伸展收尾，内容区同步呈同方向交叉微移淡入（右切右进左出、左切左进右出），底栏外框纹丝不动、零闪白。
- [ ] **跨多格切换**：`首页 ↔ 设置`（跨 3 格）绿胶囊平滑拉成一道液带扫过中间两格，内容区从对应方向轻滑直达、**不闪过历史/统计两页**。
- [ ] **高频连点与中途折返**：1 秒内狂点 `首页 → 设置 → 历史 → 首页`，底栏滑块无缝折返，内容区最多 2 层过渡、不叠层不卡死、动画结束后正常可点。
- [ ] **冷启动首屏与二级页返回**：冷启动或从二级页 `navigateBack` 返回主壳时，底栏与内容区均**不播多余滑动/淡移**；在二级页触发 `navigateToMainTab` 返回时不与退栈动画叠层。
- [ ] **弹框层级回归（防 `transform` / stacking context 穿帮）**：在首页切过一次 Tab 再切回，点击触发加入家庭弹框（`.mask`）与全局 `<AppModal />`，确认遮罩全屏覆盖且**稳稳压在底部 TabBar 之上**。
- [ ] **图标与文字同步**：切换瞬间无「白字白图标隐身在白底上」或「绿底灰字」违和感，图标无 1 帧白闪。

### 7.2 业务与跨端回归（Android 真机 + 微信小程序 + H5）
- [ ] **首页 WS 与波形**：切去「统计/设置」再切回「首页」，WebSocket 不断线、实时状态正常；停在「统计」退后台锁屏再回前台，首页 WS 触发 `ensureAlive()` 正常续命。
- [ ] **统计下钻与首页铃铛**：统计页点某日柱「查看当天」→ 自动滑向「历史」并精准定位该日；首页点铃铛/查看全部 → 滑向「历史」并定位今天。
- [ ] **设置页轮询启停**：切进「设置」开始轮询设备态，切去其他 Tab 或进二级页后轮询立即停止（查网络日志确认）。
- [ ] **弹框唯一性**：在首页点「关闭监护」、在设置页点「退出登录」，确认只弹出**单层遮罩 + 单个弹框**；弹框打开时若以代码切 Tab 能自动收口。
- [ ] **滚动位置与吸顶**：首页/统计/设置各自滚到中间后切走再切回，滚动位置保留；向下滚动时 `.sticky-top` 顶栏正常吸顶且不钻进状态栏；历史页时间线仅卡内滚动、脚注不越界。
- [ ] **未登录与账号切换**：未登录首屏不显示底栏；登出或切换账号后强制回首页且清空其它 Tab 缓存。
- [ ] **Android 硬件返回键**：后台保活开启时，在任意 Tab 按硬件返回键均退到后台而非杀死进程。
