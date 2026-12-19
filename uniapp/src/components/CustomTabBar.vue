<script setup lang="ts">
import type { IconKey } from '@/utils/icons';
import type { MainTabKey } from '@/utils/mainTab';
import { computed, ref, watch } from 'vue';
import { getIcon } from '@/utils/icons';

/**
 * 常驻单实例底部导航（单页 Tab 容器壳专用）
 *
 * 与旧实现的根本区别：不再跨 WebView 重建，因此彻底移除了
 * storage（TABBAR_PREV）/ FLIP 三段式 / 双 rAF / 400ms 去抖 / hideTabBar 全部下线。
 *
 * 动画策略（方案 §3）——「水滴伸展收尾」：
 * - 胶囊用 `left` / `right` 双边百分比定位而非 `translateX`/`scaleX`：
 *   任意拉伸宽度下 border-radius 恒为半高，两端圆角零畸变；
 * - 移动方向决定过渡：前锋边缘零延迟冲到目标格，追尾边缘慢半拍吸拢
 *   （跨格越多尾部延迟越大，形成液态拉带），中途反向时浏览器从当前插值
 *   坐标丝滑折返，不需要任何定时器复位；
 * - 首帧（dir === 'none'）显式 `transition: none`，冷启动不播放多余滑动。
 */

const props = defineProps<{
  /** 当前激活的 Tab（由主壳单向驱动） */
  modelValue: MainTabKey;
}>();

const emit = defineEmits<{
  'update:modelValue': [key: MainTabKey];
  'change': [key: MainTabKey];
}>();

interface TabItem {
  key: MainTabKey;
  label: string;
  icon: IconKey;
}

const TABS: readonly TabItem[] = [
  { key: 'home', label: '首页', icon: 'home' },
  { key: 'history', label: '历史', icon: 'clock' },
  { key: 'stats', label: '统计', icon: 'bar-chart' },
  { key: 'settings', label: '设置', icon: 'gear' },
];

const activeIndex = computed(() => Math.max(0, TABS.findIndex(t => t.key === props.modelValue)));

/** 按压反馈：用 touch 事件记录而非 :active（Android / iOS / 小程序表现更一致） */
const pressingKey = ref<MainTabKey | null>(null);

/** 移动方向与跨格步数：驱动 left/right 的不对称过渡 */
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
  // 第 i 格的严格坐标：left = i/N，right = (N-1-i)/N（相对内轨道，零 calc 误差）
  const left = `${(idx / total) * 100}%`;
  const right = `${((total - 1 - idx) / total) * 100}%`;

  if (moveDir.value === 'none')
    return { left, right, transition: 'none' };

  // 跨 1 格尾部 45ms，跨 2~3 格 75ms：跨距越大拉带越明显
  const tailDelay = moveStep.value >= 2 ? '75ms' : '45ms';
  const head = '220ms cubic-bezier(0.22, 1, 0.36, 1) 0ms';
  const tail = `280ms cubic-bezier(0.4, 0, 0.2, 1) ${tailDelay}`;

  // 往右切：right 边先冲、left 边慢半拍吸拢；往左切相反
  const transition = moveDir.value === 'right'
    ? `right ${head}, left ${tail}`
    : `left ${head}, right ${tail}`;

  return { left, right, transition };
});

function onTap(key: MainTabKey) {
  // 兜底清除按压态：极少数机型「按下后拖出元素再松手」不会触发 touchend，
  // 会卡在 scale(0.92) 微缩态
  pressingKey.value = null;
  if (key === props.modelValue)
    return;
  emit('update:modelValue', key);
  emit('change', key);
}
</script>

<template>
  <view class="tab-bar fixed flex items-center bg-card">
    <!-- 独立内轨道：与 4 个 flex-1 Tab 的可用宽度严格重合 -->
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
      :aria-label="tab.label"
      role="button"
      @touchstart="pressingKey = tab.key"
      @touchend="pressingKey = null"
      @touchcancel="pressingKey = null"
      @tap="onTap(tab.key)"
    >
      <!-- 双层叠放：灰图在下、白图在上，交叉淡入消除白底隐身与图标白闪 -->
      <view class="tab__icon-wrap">
        <image class="tab__icon tab__icon--inactive" :src="getIcon(tab.icon, 'disabled')" mode="aspectFit" />
        <image class="tab__icon tab__icon--active" :src="getIcon(tab.icon, 'white')" mode="aspectFit" />
      </view>
      <text class="tab__label text-xs">{{ tab.label }}</text>
    </view>
  </view>
</template>

<style lang="scss" scoped>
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
  border-radius: 44rpx; // 恒为半高（88rpx / 2），任意拉伸下两端圆角零畸变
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

  &__icon-wrap {
    position: relative;
    width: 36rpx;
    height: 36rpx;
  }

  &__icon {
    position: absolute;
    // 展开 inset: 0（兼容旧版 Android WebView / iOS Safari）
    top: 0;
    right: 0;
    bottom: 0;
    left: 0;
    width: 36rpx;
    height: 36rpx;
    transition: opacity 160ms ease 40ms, transform 240ms cubic-bezier(0.34, 1.4, 0.64, 1);

    // 离去项：液带尾巴开始撤离旧格时平滑退灰
    &--inactive {
      opacity: 1;
    }

    &--active {
      opacity: 0;
      transform: scale(0.86);
    }
  }

  &__label {
    color: $color-disabled;
    transition: color 160ms ease 40ms;
  }
}

// 激活项：液带前锋扫进目标格时丝滑翻白（延迟 50ms 咬合）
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
</style>
