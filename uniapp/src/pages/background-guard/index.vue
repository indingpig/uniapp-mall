<script setup lang="ts">
import type { MonitorSettings } from '@/utils/monitorSettings';
import { onShow } from '@dcloudio/uni-app';
import { computed, onBeforeUnmount, ref } from 'vue';
import { getIcon } from '@/utils/icons';
import {
  getKeepAliveWsState,
  isIgnoringBatteryOptimizations,
  isKeepAliveAvailable,
  isKeepAliveRunning,
  openAutoStartSettings,
  requestIgnoreBatteryOptimizations,
  startKeepAlive,
  stopKeepAlive,
} from '@/utils/keepalive';
import { loadMonitorSettings, persistMonitorSettings } from '@/utils/monitorSettings';

/* ------------------------------------------------------------------ */
/*  后台守护（设计板 27，Android 专属二级页；v1.1.38 三态）              */
/*  iOS / H5 端本页不出现入口（05 页 keepAliveAvailable 门控），若被直接  */
/*  打开则全部呈「不可用」空实现，无副作用                                */
/* ------------------------------------------------------------------ */

const keepAliveAvailable = isKeepAliveAvailable();

const settings = ref<MonitorSettings>(loadMonitorSettings());

/** 电池优化白名单状态：onShow 重查（用户可能刚在系统弹窗里点了允许） */
const batteryWhitelisted = ref(true);

/** 前台服务实时状态：onShow / 开关切换后重查 */
const keepAliveRunning = ref(false);

/** 原生壳 WS 连接态文案（快照）：0=断开 1=连接中 2=在线 3=凭据失效 */
const shellWsText = ref('断开');

/** 统一刷新壳连接文案：onShow / 开关切换重查落定时同步，避免文案滞后（评审 5.4） */
function refreshShellWsText() {
  const wsState = getKeepAliveWsState();
  shellWsText.value = wsState === 2 ? '在线' : wsState === 1 ? '连接中' : wsState === 3 ? '凭据失效' : '断开';
}

/** 启动过渡态（审查修复）：开启/重启服务到重查落定之间按乐观运行态展示，
 *  否则 keepAlive 已翻 true 而 keepAliveRunning 还没重查的 300ms 里会被
 *  误算成 interrupted——状态卡闪琥珀告警 + 底部弹出「重新开启守护」CTA */
const guardPending = ref(false);

/** 重查定时器句柄：重复切换先清旧的，卸载时兜底清理 */
let guardRecheckTimer: ReturnType<typeof setTimeout> | null = null;

/** 三态：off（用户未开启）/ running / interrupted（开启但服务被系统清理） */
const guardState = computed<'off' | 'running' | 'interrupted'>(() => {
  if (!settings.value.keepAlive)
    return 'off';
  if (guardPending.value)
    return 'running';
  return keepAliveRunning.value ? 'running' : 'interrupted';
});

/** 延迟重查服务真实运行态并结束过渡态（每次触发前清掉未决的旧定时器） */
function scheduleRunningRecheck(onSettled?: () => void) {
  if (guardRecheckTimer)
    clearTimeout(guardRecheckTimer);
  guardRecheckTimer = setTimeout(() => {
    guardRecheckTimer = null;
    keepAliveRunning.value = isKeepAliveRunning();
    refreshShellWsText();
    guardPending.value = false;
    onSettled?.();
  }, 300);
}

/** 立即落定：清掉未决定时器与过渡态（onShow 重查 / 卸载清理共用） */
function cancelRunningRecheck() {
  if (guardRecheckTimer) {
    clearTimeout(guardRecheckTimer);
    guardRecheckTimer = null;
  }
  guardPending.value = false;
}

function refreshAll() {
  // 回页即以真实状态落定，作废未决的乐观过渡（防止过期乐观态掩盖真实中断）
  cancelRunningRecheck();
  settings.value = loadMonitorSettings();
  batteryWhitelisted.value = isIgnoringBatteryOptimizations();
  keepAliveRunning.value = isKeepAliveRunning();
  refreshShellWsText();
}

onBeforeUnmount(cancelRunningRecheck);

onShow(refreshAll);

/* ------------------------------------------------------------------ */
/*  操作                                                                */
/* ------------------------------------------------------------------ */

/** 后台保活开关：启停前台服务 + 持久化，乐观置位 + 过渡态防误报，重查后落定 */
function onKeepAliveChange() {
  persistMonitorSettings(settings.value);
  if (settings.value.keepAlive) {
    startKeepAlive();
    keepAliveRunning.value = true;
    guardPending.value = true;
    scheduleRunningRecheck();
  }
  else {
    stopKeepAlive();
    keepAliveRunning.value = false;
    // 关闭时三态必为 off，无 interrupted 误报风险，直接落定即可
    cancelRunningRecheck();
    // 关闭即断壳连接，「实时连接」文案同步落「断开」，不等下次 onShow
    refreshShellWsText();
  }
}

/** 中断态主 CTA「重新开启守护」：拉起服务 → 乐观运行态 → 重查落定 → Toast 反馈 */
function onRestartGuard() {
  settings.value.keepAlive = true;
  persistMonitorSettings(settings.value);
  startKeepAlive();
  keepAliveRunning.value = true;
  guardPending.value = true;
  scheduleRunningRecheck(() => {
    uni.showToast({
      title: keepAliveRunning.value ? '守护已重新开启' : '已发起守护，请留意通知栏状态',
      icon: 'none',
    });
  });
}

/** 电池优化白名单行：发起系统确认框（已豁免时系统无弹窗），onShow 回来后重查 */
function onBatteryWhitelistTap() {
  if (batteryWhitelisted.value) {
    uni.showToast({ title: '已豁免电池优化，无需设置', icon: 'none' });
    return;
  }
  const fired = requestIgnoreBatteryOptimizations();
  if (!fired)
    uni.showToast({ title: '请在系统设置的电池页面手动允许', icon: 'none' });
}

/** 自启动引导：确认后按机型跳转（ROM 版本差异大，失败自动降级应用详情页） */
function onAutoStartTap() {
  uni.showModal({
    title: '允许自启动',
    content: '将跳转到系统自启动管理页，允许本应用自启动并关闭省电限制，可大幅降低锁屏后被杀概率',
    confirmText: '去设置',
    cancelText: '暂不',
    success: ({ confirm }) => {
      if (confirm)
        openAutoStartSettings();
    },
  });
}

/** 最近任务栏加锁引导（方案 §3 部署清单）：无系统 API 可跳，文字引导一步完成 */
function onRecentsLockTap() {
  uni.showModal({
    title: '最近任务栏加锁',
    content: '打开系统多任务列表，找到宝宝监护器卡片，下拉卡片（华为为点卡片上的锁图标）完成加锁。加锁后家人点「一键清理」不会杀掉守护，白天提醒更稳。',
    confirmText: '知道了',
    showCancel: false,
  });
}

function goBack() {
  uni.navigateBack();
}
</script>

<template>
  <view class="page">
    <!-- 吸顶单行导航栏（规范 5.8：返回 + 后台守护 17px SemiBold，写法同 17/25） -->
    <view class="navbar sticky-top flex items-center">
      <view class="navbar__back flex items-center justify-center" @tap="goBack">
        <image class="navbar__back-icon" :src="getIcon('chevron-left', 'ink')" mode="aspectFit" />
      </view>
      <text class="navbar__title text-main font-semibold">后台守护</text>
    </view>

    <view class="flex flex-col flex-1 gap-3">
      <!-- ========= 顶部状态卡（r20，三态，横排：左圆图标 + 右侧标题/副文） ========= -->
      <view class="card card--status bg-card rounded-card-lg flex items-center">
        <!-- running：浅绿圆 + 绿勾；interrupted：浅琥珀圆 + 琥珀感叹号；off：灰圆 + CSS 白横线 -->
        <view
          class="status-circle rounded-full flex items-center justify-center shrink-0"
          :class="{
            'status-circle--green': guardState === 'running',
            'status-circle--amber': guardState === 'interrupted',
            'status-circle--gray': guardState === 'off',
          }"
        >
          <image v-if="guardState === 'running'" class="status-circle__icon" :src="getIcon('check', 'primaryDeep')" mode="aspectFit" />
          <!-- 库内 error 图标硬编码红底（不吃 currentColor），琥珀感叹号用纯 CSS 绘制 -->
          <view v-else-if="guardState === 'interrupted'" class="status-circle__exclaim rounded-full flex flex-col items-center justify-center">
            <view class="status-circle__exclaim-bar" />
            <view class="status-circle__exclaim-dot" />
          </view>
          <!-- off 态：库内无 minus 图标，白横线用纯 CSS 绘制（v1.1.38 ④） -->
          <view v-else class="status-circle__bar" />
        </view>
        <view class="status-body flex flex-col ml-3 min-w-0 gap-1">
          <text
            class="status-title font-semibold block"
            :class="{
              'status-title--green': guardState === 'running',
              'status-title--amber': guardState === 'interrupted',
              'status-title--gray': guardState === 'off',
            }"
          >
            {{ guardState === 'running' ? '守护运行中' : (guardState === 'interrupted' ? '守护已中断' : '守护已关闭') }}
          </text>
          <text class="status-desc text-secondary block">
            {{ guardState === 'running'
              ? '原生实时连接，哭声提醒秒级到达，无需保持应用在前台'
              : (guardState === 'interrupted'
                ? '系统清理了后台服务，实时提醒可能延迟或漏报'
                : '开启后锁屏也能秒级收到哭声提醒') }}
          </text>
        </view>
      </view>

      <!-- ========= 守护设置卡（4 行） ========= -->
      <view class="group bg-card rounded-card">
        <text class="group__title text-main font-bold block">守护设置</text>
        <view class="row">
          <text class="row-title text-main">后台保活</text>
          <view class="flex-1" />
          <AppSwitch v-model="settings.keepAlive" :disabled="!keepAliveAvailable" @change="onKeepAliveChange" />
        </view>
        <view class="row" @tap="onBatteryWhitelistTap">
          <text class="row-title text-main">电池优化白名单</text>
          <view class="flex-1" />
          <text class="row-value" :class="batteryWhitelisted ? 'row-value--ok' : 'row-value--warn'">
            {{ batteryWhitelisted ? '已豁免' : '未豁免' }}
          </text>
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
        <!-- 常驻服务状态：只读行、无箭头（规范 5.8），右值贴卡片右边距与上行对齐 -->
        <view class="row">
          <text class="row-title text-main">常驻服务状态</text>
          <view class="flex-1" />
          <text
            class="row-value"
            :class="keepAliveRunning ? 'row-value--ok' : (guardState === 'interrupted' ? 'row-value--warn' : 'row-value--muted')"
          >
            {{ keepAliveRunning ? '运行中' : '未运行' }}
          </text>
        </view>
        <!-- 原生壳实时连接（方案-原生壳WebSocket秒级推送 §2.3）：秒级告警链路的真状态 -->
        <view class="row">
          <text class="row-title text-main">实时连接</text>
          <view class="flex-1" />
          <text
            class="row-value"
            :class="shellWsText === '在线' ? 'row-value--ok' : (shellWsText === '凭据失效' || shellWsText === '断开' ? 'row-value--warn' : 'row-value--muted')"
          >
            {{ shellWsText }}
          </text>
        </view>
        <view class="row" @tap="onAutoStartTap">
          <text class="row-title text-main">允许自启动</text>
          <view class="flex-1" />
          <!-- Android 无 API 查询自启动开关，恒为中性动作「去设置」，不伪造状态 -->
          <text class="row-value row-value--muted">去设置</text>
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
        <view class="row" @tap="onRecentsLockTap">
          <text class="row-title text-main">最近任务加锁</text>
          <view class="flex-1" />
          <!-- 系统无 API 查询/设置加锁状态，恒为中性动作，不伪造状态 -->
          <text class="row-value row-value--muted">去设置</text>
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
      </view>

      <!-- ========= 说明卡（三态统一文案） ========= -->
      <view class="notes rounded-lg">
        <text class="notes__line block">守护开启后 App 原生实时连接直达服务器，哭声提醒秒级到达，锁屏、切其他应用都有效。</text>
        <text class="notes__line block">重启手机后守护自动恢复实时连接，无需打开 App。</text>
        <text class="notes__line block">建议在系统多任务列表为宝宝监护器加锁，防止「一键清理」误杀守护。</text>
      </view>

      <!-- ========= 底部主 CTA：仅中断态显示 ========= -->
      <view v-if="guardState === 'interrupted'" class="cta-wrap">
        <AppButton size="cta" @tap="onRestartGuard">
          重新开启守护
        </AppButton>
      </view>
    </view>
  </view>
</template>

<style lang="scss">
page {
  background-color: $color-bg;
}
</style>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  display: flex; // 纵向 flex + 内容区 flex-1，让中断态 CTA 贴页底（同设备详情页结构）
  flex-direction: column;
  padding: rpx(20);
  padding-top: 0; // 状态栏避让移入吸顶 navbar 自身
  min-height: 100vh;
  background-color: $color-bg;
}

/* ------------------------------------------------------------------ */
/*  导航行（规范 5.8：单行导航，与 17/25 一致）                           */
/* ------------------------------------------------------------------ */

.navbar {
  gap: 20rpx;
  padding: calc(var(--status-bar-height) + 32rpx) 0 20rpx;

  &__back {
    width: 56rpx;
    height: 56rpx;
  }

  &__back-icon {
    width: 40rpx;
    height: 40rpx;
  }

  &__title {
    font-size: 33rpx; // nav-title 17px
  }
}

/* ------------------------------------------------------------------ */
/*  状态卡                                                              */
/* ------------------------------------------------------------------ */

.card {
  padding: 32rpx;
  box-shadow: $shadow-card;
}

.card--status {
  gap: 0; // 间距交给 .status-body 的 ml-3
  padding: 44rpx 32rpx;
}

.status-circle {
  width: rpx(72);
  height: rpx(72);

  &--green {
    background-color: $color-primary-soft;
  }

  &--amber {
    background-color: $color-amber-soft;
  }

  // off 态：中性灰圆 + 纯 CSS 白横线（规范 v1.1.38 ④，库内无 minus 图标）
  &--gray {
    background-color: $color-card-soft;
  }

  &__icon {
    width: rpx(32);
    height: rpx(32);
  }

  // 中断态：琥珀实心圆 + 白色竖线/圆点感叹号（纯 CSS，同 05 提示条徽章口径）；
  // gap 让竖线与圆点分离，无间距会粘连成一条竖线
  &__exclaim {
    gap: rpx(3);
    width: rpx(32);
    height: rpx(32);
    background-color: $color-amber;
  }

  &__exclaim-bar {
    width: rpx(4);
    height: rpx(12);
    border-radius: rpx(2);
    background-color: $color-white;
  }

  &__exclaim-dot {
    width: rpx(4);
    height: rpx(4);
    border-radius: 50%;
    background-color: $color-white;
  }

  &__bar {
    width: rpx(28);
    height: rpx(4);
    border-radius: rpx(2);
    background-color: $color-white;
  }
}

.status-title {
  font-size: rpx(19); // status-title 19/600

  &--green {
    color: $color-primary-deep;
  }

  &--amber {
    color: $color-amber-ink;
  }

  &--gray {
    color: $color-text-secondary;
  }
}

.status-desc {
  font-size: rpx(13);
  line-height: 1.6;
}

/* ------------------------------------------------------------------ */
/*  守护设置卡                                                          */
/* ------------------------------------------------------------------ */

.group {
  box-shadow: $shadow-card;
}

/* 卡内组标题（同设备详情页「连接信息」17px Bold） */
.group__title {
  padding: 28rpx 32rpx 4rpx;
  font-size: 34rpx;
}

.row {
  @include list-row;
}

.row-title {
  font-size: 30rpx;
  font-weight: 500;
}

.row-value {
  font-size: 28rpx;

  &--ok {
    color: $color-primary-deep;
  }

  &--warn {
    color: $color-amber-ink;
  }

  // 次级灰（「未运行」关闭态 /「去设置」中性动作，规范禁用红/琥珀以外的第四种色）
  &--muted {
    color: $color-text-secondary;
  }
}

.row-chevron {
  width: 32rpx;
  height: 32rpx;
  margin-left: 8rpx;
}

/* ------------------------------------------------------------------ */
/*  说明卡（中性浅底 r16，两条 11px 文案；三态统一，不用琥珀告警底——      */
/*  运行中/已关闭态不该显黄色，琥珀只属于中断态）                          */
/* ------------------------------------------------------------------ */

.notes {
  padding: 24rpx;
  background-color: $color-card-soft; // 与页面底色拉开可辨识色差（原 $color-input-disabled 与 $color-bg 几乎同色，真机隐身）

  &__line {
    font-size: 22rpx; // 11px
    line-height: 1.7;
    color: $color-text-secondary;

    + .notes__line {
      margin-top: 8rpx;
    }
  }
}

/* ------------------------------------------------------------------ */
/*  底部主 CTA（仅中断态渲染）                                           */
/* ------------------------------------------------------------------ */

.cta-wrap {
  margin-top: auto; // 吸收剩余空间贴底；内容超高时退化为 gap-3 的最小间距
  padding-bottom: env(safe-area-inset-bottom);
}
</style>
