<script setup lang="ts">
import type { DeviceData } from '@/api/baby';
import type { MonitorSettings } from '@/utils/monitorSettings';
import { onShow } from '@dcloudio/uni-app';
import { computed, ref } from 'vue';
import { fetchDevice, fetchDeviceSettings, fetchStatsSummary, openDeviceProvision, updateDeviceSettings } from '@/api/baby';
import { dissolveFamily, removeFamilyMember } from '@/api/family';
import { CACHE_KEY } from '@/constants/cache';
import { colors } from '@/constants/colors';
import { showAppModal, showAppModalInput } from '@/utils/appModal';
import { clearFamilyIdentity, familyErrorMessage, getFamilyMember, getFamilyRole } from '@/utils/family';
import { getIcon } from '@/utils/icons';
import { loadMonitorSettings, persistMonitorSettings } from '@/utils/monitorSettings';
import { clearPairingRecords } from '@/utils/storage';

/* ------------------------------------------------------------------ */
/*  设备信息                                                            */
/* ------------------------------------------------------------------ */

const device = ref<DeviceData>({
  name: '婴儿监护器',
  connectionText: '未连接',
  signalStrength: 0,
  isOnline: false,
});

/** 今日事件数（哭闹样本计数，server /api/stats/summary 实时口径） */
const todayCryCount = ref(0);

/** 配对记录里的设备名（BLE 广播名，如 BabyMonitor-3004） */
const pairedName = ref('');

/** 本机重命名昵称（规范 5.5「重命名」；server 注册表落地前先存本机偏好） */
const nickname = ref('');

/** 显示名：本机昵称 > 配对记录设备名 > server 设备名 */
const deviceName = computed(() => nickname.value || pairedName.value || device.value.name);

const isOnline = computed(() => device.value.isOnline);

/** 上次在线固件版本（本地缓存）：离线时 17 行展示「上次版本」（规范 §5.10①） */
const lastFwVersion = ref('');

function loadDevice() {
  fetchDevice().then((d) => {
    device.value = d;
    // 在线拿到有效版本即落缓存：33 固件版本页离线态「上次版本」的数据源（§5.10①）
    if (d.isOnline && d.fwVersion) {
      lastFwVersion.value = d.fwVersion;
      uni.setStorageSync(CACHE_KEY.LAST_FW_VERSION, d.fwVersion);
    }
  }).catch(() => {});
}

function loadSummary() {
  fetchStatsSummary().then((s) => {
    todayCryCount.value = s.today.cryCount;
  }).catch(() => {});
}

/** 本机是否家庭成员（P-02 只读）：重命名/监测设置/解除配对为所有者专属 */
const isMember = ref(false);

/* ------------------------------------------------------------------ */
/*  更换 Wi-Fi（场景 C 在线一键换网，2026-11-30 无感切换）                */
/* ------------------------------------------------------------------ */

/** 远程开窗防重入锁 */
const openingProvision = ref(false);

/** 更换 Wi-Fi 离线引导弹框（设计板 25 / v1.1.30，基底同 24 号加入弹框） */
const wifiModal = ref({ visible: false });

function showOfflineWifiModal() {
  wifiModal.value.visible = true;
}

/** 取消 / 点遮罩：关闭弹框，留在设备详情 */
function closeWifiModal() {
  wifiModal.value.visible = false;
}

/** 前往扫描：跳配对扫描页，沿用现有扫描流程 */
function goWifiScan() {
  wifiModal.value.visible = false;
  uni.navigateTo({ url: '/pages/pairing/index?mode=change-wifi&autoScan=1' });
}

/** owner 点「更换 Wi-Fi」：在线 → 远程开 5 分钟受信任配网窗后跳配对页
 *  专属模式；失败按错误类型分流（离线引导 / 静默 / toast） */
function onChangeWifi() {
  if (isMember.value || openingProvision.value)
    return;
  if (!isOnline.value) {
    showOfflineWifiModal();
    return;
  }
  openingProvision.value = true;
  uni.showLoading({ title: '正在开启配网窗口...' });
  openDeviceProvision().then(() => {
    uni.hideLoading();
    uni.showToast({ title: '已开启设备配网窗口（5 分钟）', icon: 'none' });
    setTimeout(() => {
      uni.navigateTo({ url: '/pages/pairing/index?mode=change-wifi&autoScan=1' });
    }, 400);
  }).catch((err: unknown) => {
    uni.hideLoading();
    const e = err as { statusCode?: number; code?: string; message?: string } | undefined;
    if (e?.statusCode === 503 || e?.code === 'DEVICE_OFFLINE') {
      // 设备刚离线（检查到点击之间掉线）：转离线引导弹框
      showOfflineWifiModal();
      return;
    }
    if (e?.statusCode === 401) {
      // 身份失效已由全局拦截器收敛（弹登录），此处不叠提示
      return;
    }
    uni.showToast({ title: e?.message || '开启配网窗口失败', icon: 'none' });
  }).finally(() => {
    openingProvision.value = false;
  });
}

function loadLocalRecords() {
  nickname.value = (uni.getStorageSync(CACHE_KEY.DEVICE_NAME_OVERRIDE) as string) || '';
  const paired = uni.getStorageSync(CACHE_KEY.PAIRED_DEVICE);
  pairedName.value = paired && typeof paired === 'object' && paired.name ? paired.name : '';
  isMember.value = getFamilyRole() === 'member';
  lastFwVersion.value = (uni.getStorageSync(CACHE_KEY.LAST_FW_VERSION) as string) || '';
}

/* ------------------------------------------------------------------ */
/*  监测设置（与设置页共用同一份本机偏好，见 utils/monitorSettings.ts）     */
/* ------------------------------------------------------------------ */

const settings = ref<MonitorSettings>(loadMonitorSettings());

/* ------------------------------------------------------------------ */
/*  OTA 固件升级（v1.1.41 收口：升级流程整体收敛至 33 固件版本详情页，    */
/*  本页只保留入口与「升级中」状态展示——原先内嵌的确认/进度两枚弹框、    */
/*  1.5s 轮询与触发逻辑全部迁入 pages/firmware/index.vue）               */
/* ------------------------------------------------------------------ */

/** 可用固件更新（仅所有者消费，成员视角恒 null）：驱动「新版本」徽章与 33 页数据 */
const firmwareUpdate = computed(() => (!isMember.value ? device.value.firmwareUpdate ?? null : null));

/** 升级进行中（triggered/downloading/rebooting）：「固件版本」行右值切进度文案（§5.10④） */
const otaRunning = computed(() => {
  const s = device.value.otaState;
  return !!s && (s.state === 'triggered' || s.state === 'downloading' || s.state === 'rebooting');
});

const otaLabel = computed(() => {
  const s = device.value.otaState;
  if (!s)
    return '';
  return s.state === 'rebooting' ? '重启中' : `升级中 ${s.percent}%`;
});

/** 「固件版本」行右值：升级中进度 > 版本号（离线回落上次版本缓存） > -- */
const fwRowText = computed(() => {
  if (!isMember.value && otaRunning.value)
    return otaLabel.value;
  const v = device.value.fwVersion || lastFwVersion.value;
  return v ? `v${v}` : '--';
});

/** 有更新琥珀徽章：升级中不叠显（行右值已切升级进度） */
const showUpdateBadge = computed(() => !!firmwareUpdate.value && !otaRunning.value);

/** 「固件版本」行跳 33 固件版本详情页（成员不可进入，P-02；唯一固件更新入口，
 *  琥珀更新条已于 2026-12-04 真机验收拍板移除） */
function goFirmware() {
  if (isMember.value)
    return;
  uni.navigateTo({ url: '/pages/firmware/index' });
}

/** 普通偏好行：仅落本地（与设置页共用一份 monitorSettings） */
function onSettingChange() {
  persistMonitorSettings(settings.value);
}

/** 哭声提醒请求进行中：禁用开关防并发（旧失败回滚盖掉新状态） */
const cryAlertSaving = ref(false);
/** 请求序号：仅最新一次请求允许回滚，防旧请求迟到失败误回滚 */
let cryAlertSeq = 0;

/**
 * 哭声提醒（设备级总闸，v1.1.38）：与 05 设置页同一服务端真值——
 * 拨动即调 /api/baby/settings，失败回滚 + toast；本地偏好同步落盘
 */
function onCryAlertChange() {
  if (cryAlertSaving.value)
    return;
  const next = settings.value.cryAlert;
  const seq = ++cryAlertSeq;
  cryAlertSaving.value = true;
  persistMonitorSettings(settings.value);
  updateDeviceSettings({ cryAlertEnabled: next }).catch((e) => {
    if (seq !== cryAlertSeq)
      return;
    settings.value.cryAlert = !next;
    persistMonitorSettings(settings.value);
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  }).finally(() => {
    if (seq === cryAlertSeq)
      cryAlertSaving.value = false;
  });
}

/** onShow 以服务端哭声总闸真值校正本地（其他端可能改过），失败保持本地值 */
function syncCryAlertFromServer() {
  fetchDeviceSettings().then((s) => {
    if (s && typeof s.cryAlertEnabled === 'boolean') {
      settings.value.cryAlert = s.cryAlertEnabled;
      persistMonitorSettings(settings.value);
    }
  }).catch(() => {});
}

onShow(() => {
  loadDevice();
  loadSummary();
  loadLocalRecords();
  settings.value = loadMonitorSettings();
  if (!isMember.value) {
    syncCryAlertFromServer();
  }
});

/* ------------------------------------------------------------------ */
/*  导航与操作                                                          */
/* ------------------------------------------------------------------ */

function goBack() {
  uni.navigateBack();
}

/** 重命名（规范 5.5：输入弹框；清空输入 = 恢复默认显示名） */
async function onRename() {
  const res = await showAppModalInput({
    title: '重命名设备',
    placeholderText: '输入设备名称',
    content: deviceName.value,
  });
  if (!res.ok)
    return;
  const name = res.content.trim();
  if (!name) {
    nickname.value = '';
    uni.removeStorageSync(CACHE_KEY.DEVICE_NAME_OVERRIDE);
    uni.showToast({ title: '已恢复默认名称', icon: 'none' });
    return;
  }
  if (name === deviceName.value)
    return;
  nickname.value = name;
  uni.setStorageSync(CACHE_KEY.DEVICE_NAME_OVERRIDE, name);
  uni.showToast({ title: '已重命名', icon: 'none' });
}

/**
 * 解除配对（规范 5.5 底部危险操作，仅所有者）：清 App 端配对记录（配对 +
 * 服务器地址 + 昵称），设备本身不受影响，恢复出厂只能走设备 BOOT 长按 10s
 * 硬件手势。首页/设置页经 onShow 重读 hasLocalPairing() 自动回空态/占位态。
 * 正文含 E-09 要求的分享成员后果子句；E-14：解除后 server 侧家庭共享一并解散，
 * 所有成员同步失效。owner 本机登录身份保留（2026-11-29 白名单方案）——
 * 解除配对后无需重新注册/登录，reLaunch 回首页「去配对设备」态。
 */
async function onUnpair() {
  const ok = await showAppModal({
    title: '解除配对',
    content: `将清除本机与 ${deviceName.value} 的配对记录及服务器地址，设备本身不受影响；已分享的家庭成员将同步失去访问权限。可随时重新扫描并配对接回。`,
    confirmText: '解除配对',
    danger: true,
  });
  if (!ok)
    return;
  // E-14 联动：解散家庭注册表（成员端经 WS familyChanged 收敛）；owner 身份保留
  dissolveFamily().catch(() => {});
  clearPairingRecords(); // 含固件「上次版本」缓存清理（§5.10①，收口在 storage.ts）
  uni.showToast({ title: '已解除配对', icon: 'none' });
  setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
}

/** 成员退出共享（E-13 自助路径）：清成员身份与配对记录，不影响设备与其他成员 */
async function onMemberExit() {
  const me = getFamilyMember();
  if (!me)
    return;
  const ok = await showAppModal({
    title: '退出家庭共享',
    content: '退出后将立即失去查看与接收提醒的权限，历史数据不会删除；如需再查看，请让家人重新邀请。',
    confirmText: '退出',
    danger: true,
  });
  if (!ok)
    return;
  removeFamilyMember(me.id).then(() => {
    clearFamilyIdentity();
    clearPairingRecords();
    uni.showToast({ title: '已退出家庭共享', icon: 'none' });
    setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
  }).catch((e) => {
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  });
}

/** 底部危险操作入口：member → 退出共享；owner → 解除配对 */
function onLeaveTap() {
  if (isMember.value) {
    onMemberExit();
    return;
  }
  onUnpair();
}
</script>

<template>
  <view class="page">
    <!-- 吸顶导航行（规范 5.5）：返回 + 标题 + 重命名（成员只读，无重命名） -->
    <view class="navbar sticky-top flex items-center">
      <view class="navbar__back flex items-center justify-center" @tap="goBack">
        <image class="navbar__back-icon" :src="getIcon('chevron-left', 'ink')" mode="aspectFit" />
      </view>
      <text class="navbar__title text-main font-semibold">设备详情</text>
      <text v-if="!isMember" class="navbar__action font-medium" @tap="onRename">重命名</text>
    </view>

    <view class="flex flex-col flex-1 gap-3">
      <!-- ========= 设备概览卡（r20） ========= -->
      <view class="card card--overview bg-card rounded-card-lg flex flex-col items-center">
        <view class="overview__icon rounded-full flex items-center justify-center">
          <image class="overview__icon-img" :src="getIcon('device', 'primary')" mode="aspectFit" />
        </view>
        <text class="overview__name text-main font-bold block">{{ deviceName }}</text>
        <view class="overview__status flex items-center">
          <view class="overview__dot rounded-full" :class="isOnline ? 'bg-primary' : 'bg-card-soft'" />
          <text class="overview__status-text" :style="{ color: isOnline ? colors.primaryDeep : colors.warmGray }">
            {{ isOnline ? '设备在线 · 运行正常' : '设备离线' }}
          </text>
        </view>
        <!-- 三栏指标（值 15px Bold，1px 竖分隔线）：
             已连接时长待固件遥测（todolist 改进点 8）上报 uptime 后接真数据 -->
        <view class="overview__stats flex items-center">
          <view class="overview__stat flex flex-col items-center flex-1">
            <text class="overview__stat-value text-main font-bold block">--</text>
            <text class="overview__stat-label text-secondary block">已连接</text>
          </view>
          <view class="overview__divider" />
          <view class="overview__stat flex flex-col items-center flex-1">
            <text class="overview__stat-value text-main font-bold block">{{ todayCryCount }}</text>
            <text class="overview__stat-label text-secondary block">今日事件</text>
          </view>
          <view class="overview__divider" />
          <view class="overview__stat flex flex-col items-center flex-1">
            <text class="overview__stat-value text-main font-bold block">{{ settings.sensitivity }}</text>
            <text class="overview__stat-label text-secondary block">灵敏度</text>
          </view>
        </view>
      </view>

      <!-- ========= 连接信息卡（r16）：WiFi/IP/信号固件遥测真数据（2026-11-30 无感切换） ========= -->
      <view class="group bg-card rounded-card">
        <text class="group__title text-main font-bold block">连接信息</text>
        <view class="info-row" @tap="onChangeWifi">
          <text class="row-label text-secondary shrink-0">WiFi 网络</text>
          <view class="flex-1" />
          <!-- 长 SSID 单行省略：行内 flex 布局下不收缩会挤换行/挤出容器 -->
          <text class="row-value row-value--ssid" :class="device.ssid ? 'text-main' : 'text-muted'">{{ device.ssid || '--' }}</text>
          <!-- owner 专属「更换 Wi-Fi」入口（场景 C 在线一键换网）；成员只读（P-02） -->
          <template v-if="!isMember">
            <text class="row-value row-value--action text-primary font-medium shrink-0">更换</text>
            <image class="row-chevron shrink-0" :src="getIcon('chevron-right', 'primary')" mode="aspectFit" />
          </template>
        </view>
        <view class="info-row">
          <text class="row-label text-secondary">设备 IP</text>
          <view class="flex-1" />
          <text class="row-value" :class="device.ip ? 'text-main' : 'text-muted'">{{ device.ip || '--' }}</text>
        </view>
        <view class="info-row">
          <text class="row-label text-secondary">信号强度</text>
          <view class="flex-1" />
          <text class="row-value" :class="device.rssi != null ? 'text-main' : 'text-muted'">{{ device.rssi != null ? `${device.rssi} dBm` : '--' }}</text>
        </view>
        <!-- 固件版本（v1.1.41：所有者专属入口 → 33 固件版本详情页；升级中切进度文案；
             成员只读无徽章无箭头不可进入；离线展示上次版本缓存，旧固件显示 --） -->
        <view class="info-row" @tap="goFirmware">
          <text class="row-label text-secondary">固件版本</text>
          <view class="flex-1" />
          <text class="row-value" :class="fwRowText === '--' ? 'text-muted' : 'text-main'">{{ fwRowText }}</text>
          <template v-if="!isMember">
            <view v-if="showUpdateBadge" class="fw-badge shrink-0">
              新版本
            </view>
            <!-- 箭头 muted：不抢 WiFi 行绿色「更换」入口的视觉权重（对齐设计稿） -->
            <image class="row-chevron shrink-0" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </template>
        </view>
      </view>

      <!-- 琥珀更新条已移除（2026-12-04 真机验收拍板）：固件更新唯一入口 =
           「固件版本」行，避免双入口割裂；升级中进度由行右值「升级中 XX% ›」承担 -->

      <!-- ========= 监测设置卡（r16，成员只读整卡隐藏：P-02 不可改设置） ========= -->
      <view v-if="!isMember" class="group bg-card rounded-card">
        <text class="group__title text-main font-bold block">监测设置</text>
        <view class="row">
          <text class="row-title text-main">哭声灵敏度</text>
          <view class="flex-1" />
          <!-- 灵敏度二级页 v1.2 待补（规范 5.5），暂只读展示；可在设置页 ActionSheet 调整 -->
          <text class="row-value text-secondary">{{ settings.sensitivity }}</text>
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
        <view class="row">
          <text class="row-title text-main">哭声提醒</text>
          <view class="flex-1" />
          <AppSwitch v-model="settings.cryAlert" :disabled="cryAlertSaving" @change="onCryAlertChange" />
        </view>
        <view class="row">
          <text class="row-title text-main">状态变化提醒</text>
          <view class="flex-1" />
          <AppSwitch v-model="settings.stateChangeAlert" @change="onSettingChange" />
        </view>
      </view>

      <!-- ========= 底部危险操作（member → 退出共享；owner → 解除配对） ========= -->
      <view class="unpair flex flex-col items-center">
        <AppButton variant="danger-outline" @tap="onLeaveTap">
          {{ isMember ? '退出家庭共享' : '解除配对' }}
        </AppButton>
        <text class="unpair__hint text-secondary block">{{ isMember ? '退出后需家人重新邀请才能再查看' : '解除后需重新扫描并配对设备' }}</text>
      </view>
    </view>

    <!-- ========= 更换 Wi-Fi 离线引导弹框（设计板 25 / v1.1.34 单步文案 + 严格垂直居中）
         遮罩点按 = 取消；mask flex 居中即严格垂直居中（v1.1.34 校正，不再下移 96px）==== -->
    <view v-if="wifiModal.visible" class="mask" @tap="closeWifiModal">
      <view class="wifi-modal" @tap.stop>
        <text class="wifi-modal__title text-main block">更换 Wi-Fi</text>
        <text class="wifi-modal__subtitle text-secondary block">设备当前离线，无需重置</text>
        <view class="wifi-modal__steps">
          <text class="wifi-modal__line text-main block">按住设备 BOOT 键 3 秒，看到黄灯闪后松手，</text>
          <text class="wifi-modal__line text-main block">即可进入 5 分钟蓝牙配网模式</text>
          <text class="wifi-modal__hint text-muted block">继续按满 10 秒红灯会恢复出厂，请勿长按</text>
        </view>
        <view class="wifi-modal__actions">
          <AppButton class="flex-1" variant="secondary" size="quick" @tap="closeWifiModal">
            取消
          </AppButton>
          <AppButton class="flex-1" size="quick" @tap="goWifiScan">
            前往扫描
          </AppButton>
        </view>
      </view>
    </view>

    <!-- OTA 确认/进度弹框已迁出：升级流程整体收敛至 33 固件版本详情页（v1.1.41 §5.10） -->

    <AppModal />
  </view>
</template>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  display: flex; // 纵向 flex + 内容区 flex-1，让底部危险操作贴页底（设计稿 17）
  flex-direction: column;
  padding: rpx(20); // 基础页边距（设计稿屏幕左右边距 20px）
  padding-top: 0; // 状态栏避让移入吸顶 navbar 自身（滚动吸顶后由它的不透明背景盖住状态栏区域）
  @include pb-safe(rpx(24)); // 底部说明文字避让全面屏手势条
  min-height: 100vh;
  background-color: $color-bg;
}

/* ------------------------------------------------------------------ */
/*  导航行                                                              */
/* ------------------------------------------------------------------ */

.navbar {
  // 吸顶（.sticky-top 原子类），状态栏避让放进自身 padding（写法同配对页）
  @include nav-back-row;

  &__action {
    margin-left: auto;
    padding: 12rpx 0;
    font-size: 30rpx; // 15px
    color: $color-primary-deep;
  }
}

/* ------------------------------------------------------------------ */
/*  卡片通用                                                            */
/* ------------------------------------------------------------------ */

.card {
  @include card-base;
}

.card--overview {
  padding: 48rpx 32rpx 40rpx;
}

/* 卡内单行 cell（list-item.scss：相邻行自动分割线） */
.row {
  @include list-row();
}

/* 连接信息卡的键值信息行：设计稿无行分割线 */
.info-row {
  @include list-row($divider: false);
}

/* WiFi 行的 SSID 值：单行省略，防长 SSID 挤压「更换」/箭头或换行撑破行高 */
.row-value--ssid {
  min-width: 0;
  @include ellipsis-line;
}

.info-row .row-chevron {
  margin-left: 4rpx;
}

/* 固件版本行「新版本」琥珀徽章（规范 §5.10：44×18 r9 胶囊） */
.fw-badge {
  margin-left: 16rpx;
  padding: 0 rpx(8);
  font-size: rpx(11);
  line-height: rpx(18); // 胶囊高 18px
  color: $color-amber-ink;
  background-color: $color-amber-soft;
  border-radius: rpx(9);
}

/* ------------------------------------------------------------------ */
/*  更换 Wi-Fi 离线引导弹框（设计板 25 / v1.1.30，基底同 24 号加入弹框）  */
/* ------------------------------------------------------------------ */

.mask {
  @include mask-overlay;
}

.wifi-modal {
  @include dialog-card(rpx(334), rpx(24) rpx(20) rpx(20), rpx(20));
  // 严格垂直居中（2026-11-30 真机定稿；设计稿 v1.1.30 原 y380 下移 91px
  // 为露出「更换」入口，真机评估后改回居中，其余不变）

  &__title {
    font-size: rpx(18);
    font-weight: 700;
  }

  &__subtitle {
    margin-top: rpx(8);
    font-size: rpx(13);
    text-align: center;
  }

  &__steps {
    align-self: stretch;
    margin-top: rpx(20);
  }

  // 单步两行 13/400 行高 22，在逗号处断行（v1.1.33 起，原「两条编号说明」已废弃）
  &__line {
    font-size: rpx(13);
    line-height: rpx(22);
  }

  // 11px 防误触提示（v1.1.33 补，恢复出厂红线）
  &__hint {
    margin-top: rpx(8);
    font-size: rpx(11);
    line-height: rpx(16);
  }

  &__actions {
    display: flex;
    gap: rpx(10);
    width: 100%;
    margin-top: rpx(24);
  }
}

/* OTA 弹框样式已随流程迁出（v1.1.41 → 33 固件版本详情页） */

/* ------------------------------------------------------------------ */
/*  设备概览卡                                                          */
/* ------------------------------------------------------------------ */

.overview {
  /* 注意：rpx() 入参是设计稿基准（390 画布）的 px 值，函数内部自己乘
   * 750/390 ≈ 1.923 —— 不要传 2x 导出图的像素值（会放大近一倍） */
  &__icon {
    width: rpx(68); // 68px 浅绿圈
    height: rpx(68);
    background-color: $color-primary-soft;
  }

  &__icon-img {
    width: rpx(40); // 40px 监护器图标
    height: rpx(40);
  }

  &__name {
    margin-top: 24rpx;
    font-size: rpx(19); // 19px
  }

  &__status {
    gap: 12rpx;
    margin-top: 12rpx;
  }

  &__dot {
    width: rpx(8);
    height: rpx(8);
  }

  &__status-text {
    font-size: rpx(12); // 12px
  }

  &__stats {
    align-self: stretch;
    margin-top: 32rpx;
  }

  &__stat-value {
    font-size: rpx(15); // 15px
    line-height: 1.3;
  }

  &__stat-label {
    margin-top: 4rpx;
    font-size: rpx(12); // 12px
  }

  &__divider {
    width: 1px;
    height: rpx(32);
    background-color: $color-divider;
  }
}

/* ------------------------------------------------------------------ */
/*  连接信息 / 监测设置卡                                               */
/* ------------------------------------------------------------------ */

.row-label,
.row-value {
  font-size: 28rpx; // 14px
}

/* WiFi 行「更换」入口：设计稿口径 12.5px（v1.1.41 固件页设计稿 §17 入口修订；
 * 更早的 25 号换网稿为 12px），比 row-value 默认 14px 小一档——
 * 须放在 .row-value 字号规则之后，同特异度后者胜出会被覆盖回去 */
.row-value--action {
  margin-left: 16rpx; // 与 SSID 之间留出间距（list-row 默认零 gap，避免粘连）
  font-size: rpx(12.5);
}

.row-title {
  font-size: 30rpx; // 15px
}

/* 卡内组标题（规范 5.5：「连接信息」「监测设置」17px Bold） */
.group__title {
  padding: 28rpx 32rpx 4rpx;
  font-size: 34rpx;
}

.row-chevron {
  width: 32rpx;
  height: 32rpx;
}

/* 琥珀更新条样式已随入口移除（2026-12-04 真机验收拍板，固件更新唯一入口 = 「固件版本」行） */

/* ------------------------------------------------------------------ */
/*  底部危险操作                                                        */
/* ------------------------------------------------------------------ */

.unpair {
  margin-top: auto; // 吸收剩余空间贴底；内容超高时退化为 gap-3 的最小间距

  &__hint {
    margin-top: 16rpx;
    font-size: 22rpx; // 11px
  }
}
</style>
