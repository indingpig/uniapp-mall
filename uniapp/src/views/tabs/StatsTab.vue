<script setup lang="ts">
import type { CryEpisode, DailySegmentStat } from '@/api/baby';
import { computed, onMounted, ref, watch } from 'vue';
import { fetchDailyStats, fetchStatsRange } from '@/api/baby';
import { CACHE_KEY } from '@/constants/cache';
import { colors } from '@/constants/colors';
import { useCapsuleGap } from '@/hooks/useCapsuleGap';
import { fmtDateKey, fmtDuration } from '@/utils/babyEvents';
import { getIcon } from '@/utils/icons';
import { switchMainTab } from '@/utils/mainTab';

/**
 * 统计 Tab 面板（原 pages/stats/index.vue）。
 * virtualHost 见 HistoryTab 注释（微信小程序高度链）。
 */
defineOptions({
  options: {
    virtualHost: true,
    styleIsolation: 'shared',
  },
});

const props = defineProps<{
  active: boolean;
  pageVisible: boolean;
}>();

const visible = computed(() => props.active && props.pageVisible);

const { capsuleTopGap } = useCapsuleGap();

/* ------------------------------------------------------------------ */
/*  首次空态门控                                                        */
/* ------------------------------------------------------------------ */
const hasPairedDevice = ref<boolean>(true);

/** 进入可见时执行（原 onShow）：重读配对态 → 按当前周期拉取真实统计 */
function onTabShow() {
  const paired = uni.getStorageSync(CACHE_KEY.PAIRED_DEVICE);
  hasPairedDevice.value = !!(paired && typeof paired === 'object' && paired.name);
  loadPeriod();
}

/** 空态 CTA（设计稿 13）：与首页空态同构 */
function goPairing() {
  uni.navigateTo({ url: '/pages/pairing/index' });
}

function onHelpTap() {
  uni.showToast({ title: '帮助中心开发中', icon: 'none' });
}

/* ------------------------------------------------------------------ */
/*  周期分段（今日 / 本周 / 本月）                                       */
/* ------------------------------------------------------------------ */
type Period = 'today' | 'week' | 'month';
const PERIODS: { key: Period; label: string }[] = [
  { key: 'today', label: '今日' },
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
];
const period = ref<Period>('week');

// 只消费状态段字段（date/cryCount/sleepMs/hasData…），不依赖采样参考列，
// 因此用它统一承接 /daily 与 /range.days 两种来源
const daily = ref<DailySegmentStat[]>([]);
/** 区间累计安睡时长（当前周期） */
const sleepMs = ref(0);
/** 按本地日期切分的睡眠时长（后端跨午夜切好，今天/昨天/本月前缀求和都用它） */
const sleepMsByDay = ref<Record<string, number>>({});
/** 哭闹事件段（真实进入 crying 的事件，含起止与时长） */
const cryEpisodes = ref<CryEpisode[]>([]);
/** 状态时间分布（时长口径，后端已排除 offline） */
const distribution = ref<{ status: string; ms: number; ratio: number }[]>([]);
/** 今日夜间/小睡拆分（后端按 20:00–08:00 小时边界精确切分） */
const sleepSplit = ref<{ nightMs: number; napMs: number }>({ nightMs: 0, napMs: 0 });
/** 有效监测时长（用于区分「整天离线」与「在线但没睡/没哭」） */
const monitoredMs = ref(0);
/** 点选的柱子下标（null = 周期汇总）；两卡联动，再点一次取消。仅本周逐日柱可点 */
const selectedDayIndex = ref<number | null>(null);
/** 点选的分布色段（状态名），图例加粗强调 */
const selectedSeg = ref<string | null>(null);
/** 今日环比基线：昨天整天的哭闹次数 / 睡眠时长（fetchDailyStats(2) 的首条） */
const prevDayCry = ref(0);
const prevDaySleepMs = ref(0);
const WEEKDAY = '日一二三四五六';

const DIST_META: Record<string, { label: string; color: string }> = {
  sleeping: { label: '安睡', color: colors.primary },
  awake: { label: '清醒', color: colors.gold },
  playing: { label: '清醒活跃', color: colors.orange },
  crying: { label: '哭闹', color: colors.danger },
};

function setPeriod(key: Period) {
  if (period.value === key)
    return;
  period.value = key;
  selectedDayIndex.value = null; // 切周期清空点选
  selectedSeg.value = null;
  loadPeriod();
}

/** 点选柱子查看当天；再点一次取消 */
function toggleDay(i: number) {
  selectedDayIndex.value = selectedDayIndex.value === i ? null : i;
}

async function loadPeriod() {
  if (!hasPairedDevice.value)
    return;
  try {
    const now = Date.now();
    if (period.value === 'today') {
      // 今日：区间 = 今天 0 点 → 现在。昨天单独取一份作为环比基线。
      // 所有数字（安睡/哭闹/分布/夜间小睡）都由后端按真实状态段算好，
      // 历史页查同一天用的是同一套算法，两页必然一致。
      const todayStart = dayStart(now);
      const [todayRange, prevDaily] = await Promise.all([
        fetchStatsRange(todayStart, now),
        fetchDailyStats(2),
      ]);
      applyRange(todayRange);
      daily.value = todayRange.days;
      prevDayCry.value = prevDaily.length > 1 ? prevDaily[0].cryCount : 0;
      prevDaySleepMs.value = prevDaily.length > 1 ? prevDaily[0].sleepMs : 0;
      return;
    }

    if (period.value === 'week') {
      // 本周 = 最近 7 天（含今天）。range 自带逐日 days，不必再多发一次 daily 请求
      const start = dayStart(now - 6 * 86_400_000);
      const range = await fetchStatsRange(start, now);
      daily.value = range.days;
      applyRange(range);
      return;
    }

    // 本月 = 自然月：区间严格从**本月 1 日 0 点**开始，保证 distribution /
    // cryEpisodes / sleepMs 只含本月（旧实现从上月 1 日开查，分布混进了上月数据）。
    // 「较上月」环比所需的昨日/上月数据从 daily（多取一段）里取，与区间互不干扰。
    const d = new Date();
    const thisMonthStart = new Date(d.getFullYear(), d.getMonth(), 1);
    thisMonthStart.setHours(0, 0, 0, 0);
    const prevMonthStart = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    prevMonthStart.setHours(0, 0, 0, 0);
    // daily 需要覆盖到上月 1 日才能算上月环比（sleepMs / cryCount 都从它求和）
    const spanDays = Math.ceil((now - prevMonthStart.getTime()) / 86_400_000) + 1;
    const [dailyStats, range] = await Promise.all([
      fetchDailyStats(spanDays),
      fetchStatsRange(thisMonthStart.getTime(), now),
    ]);
    daily.value = dailyStats;
    applyRange(range);
  }
  catch { /* 离线时保留空数据 */ }
}

/** 本地 0 点时间戳 */
function dayStart(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 把后端区间统计写进页面状态。
 * 时长/次数全部来自真实状态段（不受任何采样条数上限影响）；
 * 今日视图同样只取「今天」这一天的数据，故历史页与统计页同一天必然同值。
 */
function applyRange(range: Awaited<ReturnType<typeof fetchStatsRange>>) {
  sleepMs.value = range.summary.sleepMs;
  sleepMsByDay.value = range.sleepByDay;
  cryEpisodes.value = range.cryEpisodes;
  distribution.value = range.distribution;
  sleepSplit.value = range.sleepSplit;
  monitoredMs.value = range.summary.monitoredMs;
}

/* ------------------------------------------------------------------ */
/*  展示计算                                                            */
/* ------------------------------------------------------------------ */
const pad2 = (n: number): string => String(n).padStart(2, '0');
const dayOfMonth = (dateKey: string): number => Number(dateKey.slice(8));
const todayKey = computed(() => fmtDateKey(Date.now()));
const monthPrefix = computed(() => todayKey.value.slice(0, 7));
const prevMonthPrefix = computed(() => {
  const d = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
});
const elapsedDays = computed(() => Math.max(1, dayOfMonth(todayKey.value)));

/** 今日哭闹单次明细（升序）：真实哭闹事件段，按事件起点归日 */
const todayEpisodes = computed(() =>
  cryEpisodes.value.filter(e => fmtDateKey(e.startTime) === todayKey.value),
);

const todaySleepMs = computed(() => sleepMsByDay.value[todayKey.value] ?? 0);
/** 昨日睡眠（今日环比基线）：今日视图取 daily 的昨天，其余周期从 sleepByDay 取 */
const yestSleepMs = computed(() =>
  period.value === 'today'
    ? prevDaySleepMs.value
    : (sleepMsByDay.value[fmtDateKey(Date.now() - 86_400_000)] ?? 0),
);
/** 今日是否真的监测到了数据（决定「整天离线」空态，而不是显示 0 分钟安睡） */
const todayMonitoredMs = computed(() => monitoredMs.value);

function sumSleepByDay(prefix: string): number {
  let s = 0;
  for (const [k, ms] of Object.entries(sleepMsByDay.value)) {
    if (k.startsWith(prefix))
      s += ms;
  }
  return s;
}

const monthSleepMs = computed(() => sumSleepByDay(monthPrefix.value));
/**
 * 上月睡眠：与 prevMonthCry 完全对称，从 daily 里按上月前缀累加 sleepMs。
 * 不再从 sleepByDay 取——本月视图的区间已收窄到本月 1 日，sleepByDay 里
 * 根本不会有上月数据（那正是分布混月的根因）。
 */
const prevMonthSleepMs = computed(() =>
  daily.value
    .filter(d => d.date.startsWith(prevMonthPrefix.value))
    .reduce((s, d) => s + d.sleepMs, 0),
);
const monthMaxSleep = computed(() => {
  const entries = Object.entries(sleepMsByDay.value).filter(([k, ms]) => k.startsWith(monthPrefix.value) && ms > 0);
  if (entries.length === 0)
    return null;
  return entries.reduce((a, b) => (b[1] > a[1] ? b : a));
});
const monthSleepAvg = computed(() => monthSleepMs.value / elapsedDays.value);

/** 周期哭闹总数：三个周期都从 daily（真实哭闹事件）求和，与历史页同源 */
const cryTotal = computed(() => {
  const scope = period.value === 'month'
    ? daily.value.filter(d => d.date.startsWith(monthPrefix.value))
    : period.value === 'today'
      ? daily.value.filter(d => d.date === todayKey.value)
      : daily.value;
  return scope.reduce((s, d) => s + d.cryCount, 0);
});
const prevMonthCry = computed(() =>
  daily.value.filter(d => d.date.startsWith(prevMonthPrefix.value)).reduce((s, d) => s + d.cryCount, 0),
);

/** 本月柱状图：自然月按周聚合 5 柱（1-7日…月末，规范 5.3） */
const monthBuckets = computed(() => {
  if (period.value !== 'month')
    return [];
  const n = new Date();
  const monthLen = new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate();
  const bounds: [number, number][] = [[1, 7], [8, 14], [15, 21], [22, 28], [29, monthLen]];
  const cur = daily.value.filter(d => d.date.startsWith(monthPrefix.value));
  return bounds.map(([a, b]) => {
    const seg = cur.filter(d => dayOfMonth(d.date) >= a && dayOfMonth(d.date) <= b);
    return {
      key: `${a}-${b}日`,
      label: `${a}-${b}日`,
      // 柱高用真实每日安睡时长（旧实现错用采样条数 sampleCount）
      sleepMs: seg.reduce((s, d) => s + d.sleepMs, 0),
      cry: seg.reduce((s, d) => s + d.cryCount, 0),
    };
  });
});

/** 柱状图数据源：本周 = 最近 7 天逐日（可点选下钻）；本月 = 周聚合（展示为主）。
 *  incomplete = 过去无样本日（L-04③ 设备离线整天）：柱位显示 wifi-off 琥珀图标 +
 *  标签琥珀，不参与最长日与有效日均计算，不可点选下钻 */
const chartBars = computed(() => {
  if (period.value === 'week') {
    return daily.value.map((d, i) => {
      const isToday = i === daily.value.length - 1;
      // 整天无数据 = 设备当天完全没在线（hasData 来自真实状态段，比采样条数更可靠，
      // 因为「在线但没睡/没哭」也会产生采样，不能作为无数据判据）
      const incomplete = !isToday && !d.hasData;
      return {
        key: d.date,
        label: isToday ? '今天' : `周${WEEKDAY[new Date(`${d.date}T00:00:00`).getDay()]}`,
        // 柱高数据源 = 当天真实安睡时长（sleepMs），不再是采样条数
        sleepMs: d.sleepMs,
        cry: d.cryCount,
        selectable: !incomplete,
        isToday,
        incomplete,
      };
    });
  }
  return monthBuckets.value.map(b => ({ ...b, selectable: false, isToday: false, incomplete: false }));
});
const sleepMax = computed(() => Math.max(1, ...chartBars.value.map(b => b.sleepMs)));
const cryMax = computed(() => Math.max(1, ...chartBars.value.map(b => b.cry)));

/** 本周窗口内的离线整天数（L-04③）：过去 6 日中样本数为 0 的天（今天恒为实时累计） */
const weekIncompleteDays = computed(() =>
  period.value === 'week' ? chartBars.value.filter(b => b.incomplete).length : 0,
);

/** 本周有效日（设备真实在线过的天数），用于「日均（按 N 个有效日计算）」 */
const weekValidDays = computed(() => daily.value.filter(d => d.hasData).length);

/** 柱高百分比（相对组内最大值，最低 6% 保证可点视觉存在） */
function barHeight(value: number, max: number): string {
  if (max <= 0 || value <= 0)
    return '6%';
  return `${Math.max(6, Math.round((value / max) * 100))}%`;
}

const selectedDay = computed(() => (selectedDayIndex.value === null ? null : daily.value[selectedDayIndex.value]));

/** 下钻：跳转历史页并联动日期选择条定位到选中日（规范 5.2，仅本周逐日柱） */
function drillToDay() {
  const d = selectedDay.value;
  if (!d)
    return;
  // 选中的就是今天 → 就地切到「今日」周期查看当天明细，不跳历史页
  // （今日视图本身就是当天数据；历史页仅用于回看更早的日子）
  if (selectedDayIndex.value === daily.value.length - 1) {
    setPeriod('today');
    return;
  }
  // 单页壳：直接切到历史面板并带上定位日期（底栏胶囊同步滑过去）
  switchMainTab('history', { drillDate: d.date });
}

const sleepValue = computed(() => {
  if (selectedDay.value)
    return fmtDuration(sleepMsByDay.value[selectedDay.value.date] ?? 0);
  if (period.value === 'today')
    return fmtDuration(todaySleepMs.value);
  if (period.value === 'month')
    return `日均 ${fmtDuration(monthSleepAvg.value)}`;
  return fmtDuration(sleepMs.value);
});

const sleepAvgText = computed(() => {
  // 只按「真实在线过的天数」平均，整天离线的日子不该拉低日均
  const n = Math.max(1, daily.value.filter(d => d.hasData).length);
  return fmtDuration(sleepMs.value / n);
});

const sleepMaxDay = computed(() => {
  const entries = Object.entries(sleepMsByDay.value).filter(([, ms]) => ms > 0);
  if (entries.length === 0)
    return null;
  return entries.reduce((a, b) => (b[1] > a[1] ? b : a));
});

const selectedDayLabel = computed(() => {
  const d = selectedDay.value;
  if (!d)
    return '';
  const date = new Date(`${d.date}T00:00:00`);
  const isToday = d.date === todayKey.value;
  // 非今日日期统一 MM/DD 补零格式（如 10/03）
  return `${isToday ? '今天' : `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`} · 周${WEEKDAY[date.getDay()]}`;
});

const sleepSub = computed(() => {
  if (selectedDay.value)
    return `已选中：${selectedDayLabel.value} · 点击空白处返回汇总`;
  if (period.value === 'today') {
    // 有效监测时长为 0 = 今天设备压根没上线：此时显示「夜间 0s · 小睡 0s」会误导，
    // 明确告诉用户是没数据而非没睡觉（在线但没睡的情况照常显示 0s 拆分）
    if (todayMonitoredMs.value === 0)
      return '今天暂未监测到设备数据';
    return `夜间 ${fmtDuration(sleepSplit.value.nightMs)} · 小睡 ${fmtDuration(sleepSplit.value.napMs)}`;
  }
  if (period.value === 'month') {
    const max = monthMaxSleep.value;
    return `合计 ${fmtDuration(monthSleepMs.value)} · 最长 ${max ? `${fmtDuration(max[1])}（${max[0].slice(5, 7)}/${pad2(dayOfMonth(max[0]))}）` : '--'}`;
  }
  // L-04③ 部分数据态：有离线整天时改口径为「按有效日计算」（设计稿 11-部分数据）
  if (weekIncompleteDays.value > 0)
    return `日均（按 ${weekValidDays.value} 个有效日计算）`;
  return `日均 ${sleepAvgText.value}${sleepMaxDay.value ? ` · 最长 ${fmtDuration(sleepMaxDay.value[1])}（周${WEEKDAY[new Date(`${sleepMaxDay.value[0]}T00:00:00`).getDay()]}）` : ''}`;
});

/** 环比方向（规范 5.3）：睡眠↑=好转(绿)、哭闹↑=变差(红)；两期皆 0 不展示 */
function trendOf(cur: number, base: number): 'up' | 'down' | null {
  if (cur === 0 && base === 0)
    return null;
  if (cur === base)
    return null;
  return cur > base ? 'up' : 'down';
}

const trendSleep = computed<'up' | 'down' | null>(() => {
  if (period.value === 'today')
    return trendOf(todaySleepMs.value, yestSleepMs.value);
  if (period.value === 'month')
    return trendOf(monthSleepMs.value, prevMonthSleepMs.value);
  return null; // 本周不展示伪环比
});

const trendCry = computed<'up' | 'down' | null>(() => {
  // 今日/本月都走 cryTotal（真实哭闹事件求和），与历史上方数字同源
  if (period.value === 'today')
    return trendOf(cryTotal.value, prevDayCry.value);
  if (period.value === 'month')
    return trendOf(cryTotal.value, prevMonthCry.value);
  return null;
});

const cryBadgeText = computed(() => {
  if (period.value === 'today') {
    const diff = cryTotal.value - prevDayCry.value;
    return `较昨日 ${diff > 0 ? `+${diff}` : diff}`;
  }
  return `较上月 ${trendCry.value === 'up' ? '↑' : '↓'}`;
});

const cryValue = computed(() => `${selectedDay.value ? selectedDay.value.cryCount : cryTotal.value} 次`);

/** 哭闹副文统计口径：今日/本周看区间内单次，本月看本月单次 */
const subEpisodes = computed(() => {
  if (period.value === 'today')
    return todayEpisodes.value;
  if (period.value === 'month')
    return cryEpisodes.value.filter(e => fmtDateKey(e.startTime).startsWith(monthPrefix.value));
  return cryEpisodes.value;
});

const cryAvgText = computed(() => {
  const list = subEpisodes.value.map(e => e.durationMs);
  if (list.length === 0)
    return '--';
  return fmtDuration(list.reduce((s, ms) => s + ms, 0) / list.length);
});

const cryMaxText = computed(() => {
  const list = subEpisodes.value.map(e => e.durationMs);
  return list.length > 0 ? fmtDuration(Math.max(...list)) : '--';
});

const crySub = computed(() => {
  if (selectedDay.value)
    return `已选中：${selectedDayLabel.value} · 点击空白处返回汇总`;
  if (period.value === 'month')
    return `平均每周 ${(cryTotal.value * 7 / elapsedDays.value).toFixed(1)} 次 · 单次最长 ${cryMaxText.value}`;
  // L-04③ 部分数据态：副文改口径（设计稿 11-部分数据）
  if (period.value === 'week' && weekIncompleteDays.value > 0)
    return `有效日数据 · ${weekIncompleteDays.value} 天部分数据未计入`;
  return `平均单次 ${cryAvgText.value} · 最长 ${cryMaxText.value}`;
});

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 堆叠条「其他时段」中性段 = 1 - 已归类占比（今日设计稿 36/8/5% + 其他时段） */
const neutralRatio = computed(() =>
  Math.max(0, 1 - distribution.value.reduce((s, d) => s + d.ratio, 0)),
);

/**
 * 首次进入由 onMounted 触发（对齐原页面 onShow 时序）。
 * 不能用 watch(immediate)：它在 setup() 同步执行，此时 period / daily 等
 * 尚未声明（TDZ），异常会被 loadPeriod 的 catch {} 静默吞掉 → 首进零请求空屏。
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
    <view class="navbar sticky-top" :style="capsuleTopGap ? { paddingTop: `${capsuleTopGap}px` } : undefined">
      <text class="page-title text-main font-bold">统计</text>
    </view>

    <!-- ========= 首次空态门控（设计稿 13：标题由顶栏承载、分段控件隐藏、完整空态结构） ========= -->
    <template v-if="!hasPairedDevice">
      <view class="empty text-center">
        <image class="empty__img" src="/static/icons/ic-monitor-wave.svg" mode="aspectFit" />
        <text class="empty__title text-main font-semibold block">还没有统计数据</text>
        <text class="empty__text block text-secondary">连接宝宝监护器后，这里会展示宝宝的睡眠与哭闹统计</text>
      </view>
      <AppButton size="cta" @tap="goPairing">
        <image class="btn-cta__icon" :src="getIcon('bluetooth', 'white')" mode="aspectFit" />
        去配对设备
      </AppButton>
      <text class="help-link text-secondary block text-center" @tap="onHelpTap">如何配对？查看教程</text>
      <view class="card rights-card bg-card rounded-lg mt-6">
        <text class="rights-card__title text-main font-bold">连接后你将看到</text>
        <view class="rights-row flex items-center gap-3 mt-4">
          <view class="event-chip rounded-full bg-primary-soft flex items-center justify-center shrink-0">
            <image class="event-chip__icon" :src="getIcon('moon', 'primary')" mode="aspectFit" />
          </view>
          <text class="rights-row__text text-main">睡眠时长趋势与周/月对比</text>
        </view>
        <view class="rights-row flex items-center gap-3 mt-3">
          <view class="event-chip rounded-full bg-danger-soft flex items-center justify-center shrink-0">
            <image class="event-chip__icon" :src="getIcon('droplet', 'danger')" mode="aspectFit" />
          </view>
          <!-- 文案按规范 I-09 裁定：不做「平均响应」指标，改为持续时长 -->
          <text class="rights-row__text text-main">哭闹次数与持续时长</text>
        </view>
        <view class="rights-row flex items-center gap-3 mt-3">
          <view class="event-chip rounded-full bg-amber-soft flex items-center justify-center shrink-0">
            <image class="event-chip__icon" :src="getIcon('bar-chart', 'amber')" mode="aspectFit" />
          </view>
          <text class="rights-row__text text-main">状态时间分布占比</text>
        </view>
      </view>
    </template>

    <template v-else>
      <!-- ========= 周期分段控件 ========= -->
      <view class="seg bg-card rounded-pill flex items-center px-1">
        <view
          v-for="p in PERIODS"
          :key="p.key"
          class="seg__item flex-1 flex items-center justify-center rounded-pill"
          :class="{ 'seg__item--active bg-primary': period === p.key }"
          @tap="setPeriod(p.key)"
        >
          <text class="seg__label" :class="period === p.key ? 'text-white font-medium' : 'text-secondary'">{{ p.label }}</text>
        </view>
      </view>

      <!-- 部分数据提示条（L-04③，设计稿 11-部分数据）：本周有离线整天时 -->
      <view v-if="weekIncompleteDays > 0 && period === 'week'" class="partial-banner rounded-lg flex items-center">
        <image class="partial-banner__icon" :src="getIcon('wifi-off', 'amberInk')" mode="aspectFit" />
        <text class="partial-banner__text">本周有 {{ weekIncompleteDays }} 天设备离线，相关数据未计入</text>
      </view>

      <!-- ========= 睡眠时长卡 ========= -->
      <view class="card bg-card rounded-card mt-6" @tap="selectedDayIndex = null">
        <view class="flex items-center justify-between">
          <text class="card__title text-main font-semibold">睡眠时长</text>
          <view
            v-if="trendSleep"
            class="trend-badge rounded-pill flex items-center gap-1"
            :class="{ 'trend-badge--rose': trendSleep === 'down' }"
          >
            <text class="trend-badge__text">{{ period === 'today' ? '较昨日' : '较上月' }} {{ trendSleep === 'up' ? '↑' : '↓' }}</text>
          </view>
        </view>
        <view
          class="stat-value-row flex items-center"
          :class="{ 'stat-value-row--link': selectedDay }"
          :role="selectedDay ? 'button' : undefined"
          :aria-label="selectedDay ? `查看 ${selectedDayLabel} 的详情` : undefined"
          @tap.stop="selectedDay && drillToDay()"
        >
          <text class="stat-value text-main font-bold block flex-1">{{ sleepValue }}</text>
          <template v-if="selectedDay">
            <text class="drill-hint text-secondary">查看当天</text>
            <image class="drill-hint__arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </template>
        </view>
        <text class="stat-sub text-secondary block">{{ sleepSub }}</text>

        <!-- 今日：夜间/小睡分解条 + 两行图例（规范 5.3，数据粒度决定图表形态） -->
        <template v-if="period === 'today' && todaySleepMs > 0">
          <view class="sleep-split flex overflow-hidden rounded-pill mt-4" role="img" :aria-label="`夜间 ${fmtDuration(sleepSplit.nightMs)} 占 ${Math.round(sleepSplit.nightMs / todaySleepMs * 100)}%，小睡 ${fmtDuration(sleepSplit.napMs)} 占 ${Math.round(sleepSplit.napMs / todaySleepMs * 100)}%`">
            <view class="sleep-split__seg" :style="{ flexGrow: sleepSplit.nightMs, backgroundColor: colors.primary }" />
            <view v-if="sleepSplit.napMs > 0" class="sleep-split__seg" :style="{ flexGrow: sleepSplit.napMs, backgroundColor: colors.zone1 }" />
          </view>
          <view class="mt-2">
            <view class="dist-row flex items-center gap-2 mt-2">
              <view class="dist-row__dot rounded-full" :style="{ backgroundColor: colors.primary }" />
              <text class="dist-row__label text-main flex-1">夜间睡眠</text>
              <text class="dist-row__value text-secondary">{{ fmtDuration(sleepSplit.nightMs) }} · {{ Math.round(sleepSplit.nightMs / todaySleepMs * 100) }}%</text>
            </view>
            <view class="dist-row flex items-center gap-2 mt-2">
              <view class="dist-row__dot rounded-full" :style="{ backgroundColor: colors.zone1 }" />
              <text class="dist-row__label text-main flex-1">小睡</text>
              <text class="dist-row__value text-secondary">{{ fmtDuration(sleepSplit.napMs) }} · {{ Math.round(sleepSplit.napMs / todaySleepMs * 100) }}%</text>
            </view>
          </view>
        </template>

        <!-- 本周：7 日逐日柱（可点选）；本月：周聚合 5 柱（展示为主） -->
        <view v-else-if="period !== 'today'" class="bars flex items-end justify-between mt-4" :class="{ 'bars--month': period === 'month' }">
          <view
            v-for="(b, i) in chartBars"
            :key="b.key"
            class="bars__col flex-1 flex flex-col"
            :aria-label="`${b.label}，安睡 ${fmtDuration(b.sleepMs)}`"
            :role="b.selectable ? 'button' : undefined"
            @tap.stop="b.selectable && toggleDay(i)"
          >
            <view class="bars__zone flex-1 w-full flex items-end justify-center">
              <!-- L-04③ 部分数据态：离线整天显示 wifi-off 琥珀图标，无柱 -->
              <image v-if="b.incomplete" class="bars__offline" :src="getIcon('wifi-off', 'amberInk')" mode="aspectFit" />
              <view
                v-else
                class="bars__bar rounded-sm w-full"
                :style="{
                  height: barHeight(b.sleepMs, sleepMax),
                  backgroundColor: selectedDayIndex === i ? colors.primaryDeep : (b.isToday ? colors.primary : colors.zone1),
                }"
              />
            </view>
            <text class="bars__label text-secondary" :class="{ 'bars__label--today text-main': b.isToday || selectedDayIndex === i, 'bars__label--incomplete': b.incomplete }">{{ b.label }}</text>
          </view>
        </view>
      </view>

      <!-- ========= 哭闹次数卡 ========= -->
      <view class="card bg-card rounded-card mt-6" @tap="selectedDayIndex = null">
        <view class="flex items-center justify-between">
          <text class="card__title text-main font-semibold">哭闹次数</text>
          <view v-if="period === 'week' && cryTotal > 0" class="trend-badge trend-badge--amber rounded-pill">
            <text class="trend-badge__text">{{ cryTotal }} 次</text>
          </view>
          <view v-else-if="trendCry" class="trend-badge rounded-pill" :class="{ 'trend-badge--rose': trendCry === 'up' }">
            <text class="trend-badge__text">{{ cryBadgeText }}</text>
          </view>
        </view>
        <view
          class="stat-value-row flex items-center"
          :class="{ 'stat-value-row--link': selectedDay }"
          :role="selectedDay ? 'button' : undefined"
          @tap.stop="selectedDay && drillToDay()"
        >
          <text class="stat-value text-main font-bold block flex-1">{{ cryValue }}</text>
          <template v-if="selectedDay">
            <text class="drill-hint text-secondary">查看当天</text>
            <image class="drill-hint__arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </template>
        </view>
        <text class="stat-sub text-secondary block">{{ crySub }}</text>

        <!-- 今日：两次哭闹明细行（红点 + 时间 + 时长，规范 5.3） -->
        <view v-if="period === 'today' && todayEpisodes.length > 0" class="mt-1">
          <view
            v-for="ep in todayEpisodes"
            :key="ep.startTime"
            class="episode-row flex items-center gap-2 mt-2"
            :aria-label="`${hhmm(ep.startTime)} 哭闹，持续 ${fmtDuration(ep.durationMs)}`"
          >
            <text class="episode-row__time text-secondary">{{ hhmm(ep.startTime) }}</text>
            <view class="episode-row__dot rounded-full" />
            <text class="episode-row__text text-main flex-1">哭闹 · 持续 {{ fmtDuration(ep.durationMs) }}</text>
          </view>
        </view>

        <!-- 本周/本月：柱状图 -->
        <view v-else-if="period !== 'today'" class="bars flex items-end justify-between mt-4" :class="{ 'bars--month': period === 'month' }">
          <view
            v-for="(b, i) in chartBars"
            :key="b.key"
            class="bars__col flex-1 flex flex-col"
            :aria-label="`${b.label}，哭闹 ${b.cry} 次`"
            :role="b.selectable ? 'button' : undefined"
            @tap.stop="b.selectable && toggleDay(i)"
          >
            <view class="bars__zone flex-1 w-full flex items-end justify-center">
              <image v-if="b.incomplete" class="bars__offline" :src="getIcon('wifi-off', 'amberInk')" mode="aspectFit" />
              <view
                v-else
                class="bars__bar rounded-sm w-full"
                :style="{
                  height: barHeight(b.cry, cryMax),
                  backgroundColor: selectedDayIndex === i ? colors.dangerInk : (b.isToday && b.cry > 0 ? colors.danger : colors.zone3),
                }"
              />
            </view>
            <text class="bars__label text-secondary" :class="{ 'bars__label--today text-main': b.isToday || selectedDayIndex === i, 'bars__label--incomplete': b.incomplete }">{{ b.label }}</text>
          </view>
        </view>
      </view>

      <!-- ========= 状态时间分布卡 ========= -->
      <view class="card bg-card rounded-card mt-6">
        <view class="flex items-center justify-between">
          <text class="card__title text-main font-semibold">状态时间分布</text>
          <text class="text-secondary">{{ PERIODS.find(p => p.key === period)?.label }}</text>
        </view>
        <view v-if="distribution.length > 0" class="dist-bar flex overflow-hidden rounded-pill mt-4">
          <view
            v-for="(d, i) in distribution"
            :key="d.status"
            :style="{ flexGrow: d.ratio, backgroundColor: DIST_META[d.status]?.color ?? colors.cardSoft }"
            class="dist-bar__seg"
            :class="{ 'dist-bar__seg--first': i === 0, 'dist-bar__seg--last': i === distribution.length - 1 && neutralRatio <= 0 }"
            :aria-label="`${DIST_META[d.status]?.label ?? d.status}，${fmtDuration(d.ms)}，占比 ${Math.round(d.ratio * 100)}%`"
            role="button"
            @tap.stop="selectedSeg = selectedSeg === d.status ? null : d.status"
          />
          <view
            v-if="neutralRatio > 0"
            class="dist-bar__seg"
            :style="{ flexGrow: neutralRatio, backgroundColor: colors.cardSoft }"
            :aria-label="`其他时段，占比 ${Math.round(neutralRatio * 100)}%`"
          />
        </view>
        <view v-if="distribution.length > 0" class="mt-4">
          <view
            v-for="d in distribution"
            :key="d.status"
            class="dist-row flex items-center gap-2 mt-2"
            :class="{ 'dist-row--emphasized': selectedSeg === d.status }"
          >
            <view class="dist-row__dot rounded-full" :style="{ backgroundColor: DIST_META[d.status]?.color }" />
            <text class="dist-row__label text-main flex-1">{{ DIST_META[d.status]?.label ?? d.status }}</text>
            <text class="dist-row__value text-secondary">{{ fmtDuration(d.ms) }} · {{ Math.round(d.ratio * 100) }}%</text>
          </view>
        </view>
        <text v-else class="text-secondary block mt-4">暂无采样数据</text>
        <text class="footnote text-muted block text-center mt-3">其余为有动静事件片段，不计入状态时长</text>
      </view>
    </template>

    <!-- 底部导航与全局弹框由主壳 pages/home/index.vue 统一挂载（唯一实例） -->
  </view>
</template>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  padding: rpx(20);
  padding-top: 0; // 状态栏避让移入吸顶 navbar 自身（滚动吸顶后由它的不透明背景盖住状态栏区域）
  // 单页壳下改为 100%（继承 .tab-panel 高度）；小程序的 100vh 与实际容器不一致，
  // 用 100vh 会让内容溢出面板、滚动落到面板外（吸顶失效）
  height: 100%;
  overflow-y: auto;
  background-color: $color-bg;
  @include pb-safe(160rpx);
}

.navbar {
  // 吸顶（.sticky-top 原子类）：页面在 .page 内滚动，大标题固定不随内容滚走（小程序端
  // 胶囊避让由模板条件内联 paddingTop 提供）。状态栏避让放进自身 padding：吸顶后不透明
  // 背景盖住状态栏区域；标题到内容统一 32rpx（12rpx + 标题自带 16rpx，与设置页对齐）
  padding: calc(var(--status-bar-height) + 12rpx) 0 32rpx;
}

.page-title {
  @include page-title;
}

/* ---------- 分段控件（h42 r22） ---------- */
.seg {
  height: 81rpx;
  border: 1px solid $color-border;

  &__item {
    height: 69rpx;

    &--active {
      box-shadow: 0 2rpx 8rpx rgba(60, 50, 30, 0.08);
    }
  }

  &__label {
    font-size: 27rpx;
  }
}

/* ---------- 卡片通用 ---------- */
.card {
  @include card-base($shadow: false);
}

.card__title {
  font-size: 31rpx; // card-title 15px
}

.stat-value {
  margin-top: 16rpx;
  font-size: 42rpx; // 22px
}

.stat-sub {
  margin-top: 8rpx;
  font-size: 25rpx;
}

/* ---------- 环比徽章（规范 5.3：睡眠↑绿/↓红，哭闹↑红/↓绿） ---------- */
.trend-badge {
  padding: 6rpx 18rpx;
  background-color: $color-primary-soft;

  &--amber {
    background-color: $color-amber-soft;

    // scoped 内显式覆写字色：勿依赖模板原子类（会被本组件 scoped 基础色压过）
    .trend-badge__text {
      color: $color-amber-ink;
    }
  }

  &--rose {
    background-color: $color-danger-soft;

    .trend-badge__text {
      color: $color-danger;
    }
  }

  &__text {
    font-size: 23rpx;
    font-weight: 500;
    color: $color-primary-deep;
  }
}

/* ---------- 7 日柱状（h48，今天高亮） / 本月周聚合 5 柱 ---------- */
.bars {
  height: 130rpx; // 柱 48px + 标签

  &--month .bars__bar {
    max-width: 84rpx; // 周聚合柱更宽更圆（设计稿 11-本月态）
    border-radius: 16rpx;
  }

  &__col {
    height: 100%;
  }

  &__bar {
    max-width: 40rpx;
    min-height: 8rpx;
    transition: height 150ms ease; // 规范 5.2：周期切换 150ms 联动
  }

  // 柱区：柱子从这里"向上长"，标签行固定在底部
  &__zone {
    min-height: 0;
  }

  &__label {
    // text 在 H5 渲染为 inline,width/text-align 需要显式 block,才能与居中的立柱对中
    // 每列 flex-1 + 列内居中 = 标签锚定柱中心（规范 v1.1.18 逐柱定位规则）
    display: block;
    width: 100%;
    text-align: center;
    font-size: 20rpx;

    &--today {
      font-weight: 500;
    }
  }
}

/* ---------- 今日睡眠分解条（夜间/小睡） ---------- */
.sleep-split {
  height: 44rpx;

  &__seg {
    min-width: 24rpx;
  }
}

/* ---------- 状态分布堆叠条 ---------- */
.dist-bar {
  height: 24rpx;

  &__seg--first {
    border-radius: 12rpx 0 0 12rpx;
  }

  &__seg--last {
    border-radius: 0 12rpx 12rpx 0;
  }
}

.dist-row {
  &__dot {
    width: 14rpx;
    height: 14rpx;
  }

  &__label {
    font-size: 27rpx;
  }

  &__value {
    font-size: 25rpx;
  }
}

/* ---------- 今日哭闹明细行 ---------- */
.episode-row {
  min-height: 48rpx;

  &__time {
    width: 88rpx;
    font-size: 25rpx;
  }

  &__dot {
    width: 14rpx;
    height: 14rpx;
    background-color: $color-danger;
  }

  &__text {
    font-size: 27rpx;
  }
}

.footnote {
  font-size: 21rpx;
}

/* ---------- 下钻行（选中日可点） ---------- */
.stat-value-row--link {
  cursor: pointer;
}

.drill-hint {
  font-size: 23rpx;
  white-space: nowrap;
}

.drill-hint__arrow {
  width: 28rpx;
  height: 28rpx;
  margin-left: 4rpx;
}

/* ---------- 分布图例强调 ---------- */
.dist-row--emphasized {
  .dist-row__label {
    font-weight: 700;
  }

  .dist-row__value {
    color: $color-text-primary;
    font-weight: 600;
  }
}

/* ---------- 首次空态（设计稿 13：完整结构同首页空态；.page-title 见上方统一定义） ---------- */
.empty {
  // 空态统一自 state.scss（与历史页同形状）
  @include empty-state;

  &__img {
    @include empty-img;
  }

  &__title {
    margin-top: 16rpx;
    font-size: 37rpx; // 19px
  }

  &__text {
    @include empty-text;
    max-width: 480rpx;
  }
}

/* 空态预告卡（「连接后你将看到」）与 CTA 图标——样式对齐首页空态 */
.btn-cta__icon {
  width: 36rpx;
  height: 36rpx;
}

.help-link {
  margin-top: 20rpx;
  font-size: 25rpx;
}

.rights-card {
  &__title {
    font-size: 30rpx;
  }
}

.rights-row {
  &__text {
    font-size: 27rpx; // 14px
    font-weight: 500;
  }
}

.event-chip {
  width: 64rpx;
  height: 64rpx;

  &__icon {
    width: 32rpx;
    height: 32rpx;
  }
}

/* ---------- 部分数据态（L-04③，设计稿 11-部分数据） ---------- */
.partial-banner {
  margin-top: 24rpx; // 与分段控件拉开呼吸距（原先零间距贴死，而横幅下方卡片是 mt-6，上下失衡）
  gap: 12rpx;
  padding: 20rpx 24rpx;
  background-color: $color-amber-soft;

  &__icon {
    width: 32rpx;
    height: 32rpx;
  }

  &__text {
    font-size: 24rpx;
    font-weight: 500;
    color: $color-amber-ink;
  }
}

/* 横幅存在时首卡上距收紧（48rpx→32rpx），保持垂直节奏 */
.partial-banner + .card {
  margin-top: 32rpx;
}

.bars__offline {
  margin-bottom: 10rpx; // 与柱底呼吸感对齐，不再紧贴下方星期标签
  width: 40rpx;
  height: 40rpx;
}

.bars__label--incomplete {
  color: $color-amber-ink;
}
</style>
