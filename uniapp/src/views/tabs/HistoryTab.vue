<script setup lang="ts">
import type { TimelineEvent } from '@/api/baby';
import type { StatusEvent } from '@/utils/babyEvents';
import type { IconKey } from '@/utils/icons';
import { computed, onMounted, ref, watch } from 'vue';
import { fetchHistoryRange } from '@/api/baby';
import { EVENT_META } from '@/constants/babyStatus';
import { CACHE_KEY } from '@/constants/cache';
import { useCapsuleGap } from '@/hooks/useCapsuleGap';
import { fmtDuration, segmentsToEvents } from '@/utils/babyEvents';
import { getIcon } from '@/utils/icons';
import { consumeHistoryDrillDate, consumeLegacyDrillDate } from '@/utils/mainTab';

/**
 * 历史 Tab 面板（原 pages/history/index.vue）
 *
 * 单页容器壳下：微信小程序自定义组件默认会插一层 height:auto 宿主节点，
 * 会截断 .tab-panel → .page 的高度链（scroll-view 撑爆屏幕），故必须 virtualHost。
 */
defineOptions({
  options: {
    virtualHost: true,
    styleIsolation: 'shared',
  },
});

const props = defineProps<{
  /** 是否为当前激活 Tab */
  active: boolean;
  /** 主壳页面是否可见（onShow/onHide 由主壳统一下发） */
  pageVisible: boolean;
}>();

/** 真正可见 = 激活且页面在前台（取代原页面的 onShow 语义） */
const visible = computed(() => props.active && props.pageVisible);

const { capsuleTopGap } = useCapsuleGap();

// 返回键保活由主壳统一注册（原各 Tab 页重复注册 4 次，现收敛为 1 处）

/* ------------------------------------------------------------------ */
/*  首次空态门控（与首页一致：未配对设备显示空壳）                        */
/* ------------------------------------------------------------------ */
const hasPairedDevice = ref<boolean>(true);
const DAY_MS = 86_400_000;
const dayOffset = ref(0); // 0 = 今天
/** 进入可见时执行（原 onShow）：重读配对态 → 消费下钻信号 → 拉当天数据 */
function onTabShow() {
  const paired = uni.getStorageSync(CACHE_KEY.PAIRED_DEVICE);
  hasPairedDevice.value = !!(paired && typeof paired === 'object' && paired.name);

  // 下钻联动（规范 5.2）：优先取内存态信号，兼顾旧 storage 键的一次性兜底
  const drill = consumeHistoryDrillDate() ?? consumeLegacyDrillDate();
  if (drill && typeof drill === 'string') {
    const drillMs = new Date(`${drill}T00:00:00`).getTime();
    const todayMs = new Date();
    todayMs.setHours(0, 0, 0, 0);
    // dayOffset 正数 = 往过去走（shiftDay(1) 即回退一天），过去日期取正偏移
    const diffDays = Math.round((drillMs - todayMs.getTime()) / 86_400_000);
    dayOffset.value = Math.min(6, Math.max(0, -diffDays));
  }
  loadDay();
}

/* ------------------------------------------------------------------ */
/*  日期选择（保留 7 天，今天右箭头禁用）                                 */
/* ------------------------------------------------------------------ */
const selectedDate = computed(() => new Date(Date.now() - dayOffset.value * DAY_MS));
const dateText = computed(() => {
  const d = selectedDate.value;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
});
const subText = computed(() => {
  if (dayOffset.value === 0)
    return '今天';
  const d = selectedDate.value;
  return `周${'日一二三四五六'[d.getDay()]}`;
});
const isToday = computed(() => dayOffset.value === 0);

function shiftDay(delta: number) {
  const next = dayOffset.value + delta;
  if (next < 0 || next > 6)
    return; // 保留 7 天
  dayOffset.value = next;
  loadDay();
}

/* ------------------------------------------------------------------ */
/*  数据：当天记录 → 事件时间线 + 概要                                   */
/* ------------------------------------------------------------------ */
interface TimelineRow {
  key: string;
  ts: number;
  timeText: string;
  icon: IconKey;
  color: string;
  chipBg: string;
  title: string;
  detail: string;
}

const rows = ref<TimelineRow[]>([]);
const eventCount = ref(0);
const cryCount = ref(0);
const sleepMs = ref(0);
const loading = ref(false);

const META_TITLE: Record<string, string> = {
  sleeping: '开始安睡',
  awake: '开始清醒',
  playing: '清醒活跃',
  crying: '开始哭闹',
  offline: '设备离线',
};
const META_SUB: Record<string, string> = {
  sleeping: '音量回落至底噪区间',
  awake: '有咿呀声活动',
  playing: '持续发声，起伏较大',
  crying: '哭声特征匹配',
  offline: '连接中断',
};
/**
 * 跨日延续段的文案（startedInRange === false）。
 * 这类段在 00:00 之前就已经开始，本日区间只是它的后半截——写「开始安睡」
 * 会让概要栏显示「哭闹提醒 0」而时间线 00:00 却写「开始哭闹」，自相矛盾。
 */
const META_TITLE_CARRY: Record<string, string> = {
  sleeping: '延续安睡（跨日）',
  awake: '延续清醒（跨日）',
  playing: '延续活跃（跨日）',
  crying: '延续哭闹（跨日）',
  offline: '延续离线（跨日）',
};
const META_SUB_CARRY: Record<string, string> = {
  sleeping: '当日零点已处于安睡',
  awake: '当日零点已处于清醒',
  playing: '当日零点已处于活跃',
  crying: '当日零点前开始哭闹',
  offline: '当日零点前已离线',
};

function fmtTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
}

function loadDay() {
  const start = new Date(selectedDate.value);
  start.setHours(0, 0, 0, 0);
  const end = start.getTime() + DAY_MS;
  const rangeEnd = Math.min(end, Date.now());
  loading.value = true;
  // 直接取后端已算好的真实状态段与概要：哭闹次数/累计安睡与统计页同源，
  // 不受任何采样条数上限影响（旧实现 pageSize=1000 只覆盖 8.3 分钟）
  fetchHistoryRange(start.getTime(), rangeEnd)
    .then(({ segments, events, summary }) => {
      sleepMs.value = summary.sleepMs;
      cryCount.value = summary.cryCount;
      rows.value = buildRows(segmentsToEvents(segments), events ?? []).sort((a, b) => b.ts - a.ts);
      eventCount.value = rows.value.length;
    })
    .catch(() => {})
    .finally(() => { loading.value = false; });
}

/** 状态切换事件 + 噪声事件层（规范 T-07）按时间归并成时间线行 */
function buildRows(
  statusEvents: StatusEvent[],
  noiseEvents: TimelineEvent[],
): TimelineRow[] {
  const statusRows = statusEvents.map((e, idx) => {
    const m = EVENT_META[e.to as keyof typeof EVENT_META] ?? EVENT_META.offline;
    // 标题行 = 事件名 · 原因；副文 = 持续时长（≥1 分钟才显示，对齐设计稿 10）。
    // startedInRange=false 的段是从前一日延续进来的，用「延续…（跨日）」文案区分
    const carry = !e.startedInRange;
    const title = carry
      ? `${META_TITLE_CARRY[e.to] ?? '状态延续（跨日）'} · ${META_SUB_CARRY[e.to] ?? ''}`
      : `${META_TITLE[e.to] ?? '状态切换'} · ${META_SUB[e.to] ?? ''}`;
    const detail = e.durationMs >= 60_000 ? `持续 ${Math.round(e.durationMs / 60_000)} 分钟` : '短暂出现';
    return {
      // key 带上状态与下标：同刻多段（如 00:00 处连续切换）时纯时间戳会碰撞
      key: `seg-${e.time}-${e.to}-${idx}`,
      ts: e.time,
      timeText: fmtTime(e.time),
      icon: m.icon,
      color: m.color,
      chipBg: m.chipBg,
      title,
      detail,
    };
  });
  const noiseMeta = EVENT_META.noise;
  const noiseRows: TimelineRow[] = noiseEvents.map(e => ({
    key: `noise-${e.time}`,
    ts: e.time,
    timeText: fmtTime(e.time),
    icon: noiseMeta.icon,
    color: noiseMeta.color,
    chipBg: noiseMeta.chipBg,
    title: '有动静 · 翻身声检测',
    detail: '短暂出现',
  }));
  return [...statusRows, ...noiseRows];
}

const sleepText = computed(() => fmtDuration(sleepMs.value));

/**
 * 首次进入由 onMounted 触发（对齐原页面 onShow 在挂载后的时序）。
 * 绝不能用 watch(immediate) —— 它在 setup() 同步执行，而此时下方声明的
 * rows / loading / selectedDate 等仍处于 TDZ，会抛 ReferenceError 白屏。
 */
onMounted(() => {
  if (visible.value)
    onTabShow();
});

watch(visible, (v) => {
  if (v)
    onTabShow();
});
</script>

<template>
  <view class="page">
    <view class="navbar" :style="capsuleTopGap ? { paddingTop: `${capsuleTopGap}px` } : undefined">
      <text class="page-title text-main font-bold">历史</text>
    </view>

    <!-- ========= 首次空态门控 ========= -->
    <view v-if="!hasPairedDevice" class="empty text-center">
      <image class="empty__img" src="/static/icons/ic-monitor-wave.svg" mode="aspectFit" />
      <text class="empty__text block text-secondary">连接设备后，这里会记录宝宝的状态变化</text>
    </view>

    <template v-else>
      <!-- ========= 日期选择条 ========= -->
      <view class="date-bar bg-card rounded-card flex items-center">
        <view class="date-bar__arrow flex items-center justify-center" @tap="shiftDay(1)">
          <image class="date-bar__arrow-icon" :src="getIcon('chevron-left', dayOffset >= 6 ? 'muted' : 'ink')" mode="aspectFit" />
        </view>
        <view class="flex-1 text-center">
          <text class="date-bar__date text-main block">{{ dateText }}</text>
          <text class="date-bar__sub text-secondary block">{{ subText }}<text v-if="isToday"> · 周{{ '日一二三四五六'[new Date().getDay()] }}</text></text>
        </view>
        <view class="date-bar__arrow flex items-center justify-center" :class="{ 'date-bar__arrow--disabled': isToday }" @tap="!isToday && shiftDay(-1)">
          <image class="date-bar__arrow-icon" :src="getIcon('chevron-right', isToday ? 'muted' : 'ink')" mode="aspectFit" />
        </view>
      </view>

      <!-- ========= 概要三栏 ========= -->
      <view class="summary bg-card rounded-card flex items-center">
        <view class="summary__col flex-1 text-center">
          <text class="summary__value text-main font-bold">{{ eventCount }}</text>
          <text class="summary__label text-secondary block">事件总数</text>
        </view>
        <view class="summary__divider" />
        <view class="summary__col flex-1 text-center">
          <text class="summary__value font-bold text-danger">{{ cryCount }}</text>
          <text class="summary__label text-secondary block">哭闹提醒</text>
        </view>
        <view class="summary__divider" />
        <view class="summary__col flex-1 text-center">
          <text class="summary__value font-bold text-primary-deep">{{ sleepText }}</text>
          <text class="summary__label text-secondary block">累计安睡</text>
        </view>
      </view>

      <!-- ========= 时间线 ========= -->
      <view class="timeline bg-card rounded-card">
        <view class="flex items-center justify-between px-8 pt-6">
          <text class="timeline__title text-main font-semibold">时间线</text>
          <text class="timeline__meta text-secondary">共 {{ eventCount }} 条 · 倒序</text>
        </view>
        <view v-if="rows.length > 0" class="timeline__scroll-wrap">
          <scroll-view scroll-y class="timeline__list">
            <view class="flex flex-col px-8 pb-4 pt-2">
              <view v-for="r in rows" :key="r.key" class="tl-row flex items-start gap-3">
                <text class="tl-row__time text-muted shrink-0">{{ r.timeText }}</text>
                <view class="tl-row__chip rounded-full flex items-center justify-center shrink-0" :style="{ background: r.chipBg }">
                  <image class="tl-row__icon" :src="getIcon(r.icon, r.color)" mode="aspectFit" />
                </view>
                <view class="flex-1 min-w-0">
                  <text class="tl-row__title text-main block">{{ r.title }}</text>
                  <text class="tl-row__sub text-secondary block">{{ r.detail }}</text>
                </view>
              </view>
            </view>
          </scroll-view>
          <!-- 底部柔和淡出：滚动高度非行高整数倍时，最后一行不再生硬腰斩直怼脚注 -->
          <view class="timeline__fade" />
        </view>
        <view v-else class="timeline__empty flex flex-col items-center py-8 gap-2">
          <image class="timeline__empty-icon" :src="getIcon('clock-empty', 'empty')" mode="aspectFit" />
          <text class="text-secondary">当天暂无事件记录</text>
        </view>
        <text class="timeline__foot text-muted block text-center pb-4">事件记录保留 7 天 · 更早记录见统计页</text>
      </view>
    </template>

    <!-- 底部导航与全局弹框由主壳 pages/home/index.vue 统一挂载（唯一实例） -->
  </view>
</template>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  // 固定视口骨架：外层不滚动，滚动收敛到时间线卡内（scroll-view）
  // 单页壳下改为 100%（继承 .tab-panel），避免小程序 100vh 与容器高度不一致
  height: 100%;
  padding: rpx(20);
  padding-top: var(--status-bar-height);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: $color-bg;
  @include pb-safe(160rpx); // 悬浮 TabBar + 手势条一致呼吸距
}

.navbar {
  gap: 20rpx;
  // 与设置页对齐：容器上避让 12rpx（对应设置页 .main 的 padding-top）+ 标题自带 16rpx，
  // 标题到内容统一 32rpx（本页骨架固定不滚动，无需 sticky）
  padding: 12rpx 0 32rpx;

  &__back {
    width: 56rpx;
    height: 56rpx;
  }
}

.page-title {
  @include page-title;
}

/* ---------- 日期条 ---------- */
.date-bar {
  padding: 20rpx 24rpx;
  border: 1px solid $color-border;

  &__arrow {
    width: 56rpx;
    height: 56rpx;

    &--disabled {
      opacity: 0.4;
    }
  }

  &__arrow-icon {
    width: 36rpx;
    height: 36rpx;
  }

  &__date {
    font-size: 33rpx; // 17px
    font-weight: 600;
  }

  &__sub {
    margin-top: 4rpx;
    font-size: 25rpx;
  }
}

/* ---------- 概要三栏 ---------- */
.summary {
  margin-top: 27rpx;
  padding: 28rpx 0;

  &__value {
    font-size: 42rpx; // 大数值
  }

  &__label {
    margin-top: 8rpx;
    font-size: 25rpx;
  }

  &__divider {
    width: 1px;
    height: 56rpx;
    background-color: $color-divider;
  }
}

/* ---------- 时间线（行高档位：时间线行 38px；卡内滚动） ---------- */
.timeline {
  margin-top: 27rpx;
  border: 1px solid $color-border;
  // 撑满页面剩余高度：标题/脚注固定，仅列表区滚动
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;

  &__title {
    font-size: 31rpx; // card-title 15px(600)
    padding-bottom: 16rpx;
  }

  &__meta {
    font-size: 25rpx;
  }

  // 滚动区外层：scroll-view 的定位父级，底部供淡出遮罩锚定
  &__scroll-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  &__list {
    // uni-h5 的 view 默认 content-box，scroll-view 作为 flex 子项需显式收缩
    flex: 1;
    min-height: 0;
    box-sizing: border-box;
  }

  // 淡出遮罩：透明 → 卡片底色，柔化裁切边缘；pointer-events 不挡滚动
  &__fade {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 28rpx;
    pointer-events: none;
    background: linear-gradient(to bottom, rgba(255, 255, 255, 0), $color-card);
  }

  &__empty {
    flex: 1;
    justify-content: center;
  }

  &__empty-icon {
    width: 72rpx;
    height: 72rpx;
  }

  &__foot {
    margin-top: 8rpx;
    padding-top: 16rpx;
    border-top: 1px solid $color-divider; // 顶部分割线：脚注与滚动区视觉分离
    font-size: 21rpx;
  }
}

.tl-row {
  // 时间线行档位 38px：内容 20 + 2 + 16，由行内元素自然撑开
  padding: 12rpx 0;

  &__time {
    width: 69rpx; // 时间沟 36px
    font-size: 25rpx;
    line-height: 39rpx; // 对齐 chip 中心
  }

  &__chip {
    width: 62rpx; // 32px
    height: 62rpx;
  }

  &__icon {
    width: 32rpx;
    height: 32rpx;
  }

  &__title {
    font-size: 27rpx; // body 14px
    font-weight: 500;
  }

  &__sub {
    margin-top: 4rpx;
    font-size: 24rpx;
  }
}

/* ---------- 首次空态 ---------- */
.empty {
  // 空态统一自 state.scss（与历史页同形状）
  @include empty-state;

  &__img {
    @include empty-img;
  }

  &__text {
    @include empty-text;
  }
}
</style>
