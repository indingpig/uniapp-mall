<script setup lang="ts">
import type { DeviceData } from '@/api/baby';
import type { MonitorSettings } from '@/utils/monitorSettings';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { logoutAccount } from '@/api/auth';
import { fetchDevice, fetchDeviceSettings, updateDeviceSettings } from '@/api/baby';
import { fetchFamilyOverview, removeFamilyMember } from '@/api/family';
import { useCapsuleGap } from '@/hooks/useCapsuleGap';
import { showAppModal } from '@/utils/appModal';
import { isDebugMode, setDebugMode } from '@/utils/debugMode';
import {
  clearFamilyIdentity,
  familyErrorMessage,
  getFamilyMember,
  getFamilyOwner,
  getFamilyRole,
} from '@/utils/family';
import { syncHmsPushToken, unbindHmsPushToken } from '@/utils/hmsPush';
import { getIcon } from '@/utils/icons';
import {
  isKeepAliveAvailable,
  isKeepAliveRunning,
  syncKeepAliveConfig,
} from '@/utils/keepalive';
import { loadMonitorSettings, persistMonitorSettings } from '@/utils/monitorSettings';
import { ensureNotificationEnabled, guideOffSystemNotification, isNotificationAuthorized } from '@/utils/notify';
import { clearPairingRecords, hasLocalPairing } from '@/utils/storage';

/**
 * 设置 Tab 面板（原 pages/settings/index.vue）。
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
/*  设备信息                                                            */
/* ------------------------------------------------------------------ */

const device = ref<DeviceData>({
  name: '婴儿监护器',
  connectionText: '未连接',
  signalStrength: 0,
  isOnline: false,
});

/** 未配对时设备行显示占位态（server /device 是写死假数据，见 todolist v1.2 注册表项） */
const hasPairedDevice = ref(false);

function loadDevice() {
  fetchDevice().then((d) => {
    // 判空防御：401 错误体过 ApiResponse 解包后可能 resolve 出 undefined，
    // 直接赋值会让模板 device.name 炸渲染白屏（2026-11-28 实证；根修在
    // createRequest.ts 的 statusCode 检查，这里是 belt-and-suspenders）
    if (d)
      device.value = d;
  }).catch(() => {
    // 断网/服务器不可达: 不保留上次成功拉到的在线态（防假在线——
    // 2026-11-25 实测断所有网后设置页徽章仍显示「在线」）
    device.value = { ...device.value, isOnline: false, connectionText: '无法连接服务器' };
  });
}

/** 页面可见期间轮询设备状态（tabBar 页 mount 后常驻，仅靠 onShow 刷新的话，
 * 停留在本页时的断网/恢复要等切页面才反映——2026-11-25 实测） */
let devicePollTimer: ReturnType<typeof setInterval> | null = null;

function startDevicePoll() {
  if (devicePollTimer)
    return;
  devicePollTimer = setInterval(loadDevice, 5000);
}

function stopDevicePoll() {
  if (devicePollTimer) {
    clearInterval(devicePollTimer);
    devicePollTimer = null;
  }
}

/* ------------------------------------------------------------------ */
/*  监控设置（本机偏好收敛在 utils/monitorSettings.ts，设备详情页共用）    */
/*  v1.1.38 三开关口径：推送通知=本机总闸；哭声提醒=设备级总闸（owner，    */
/*  走 server /api/baby/settings 真值）；离线警告推送=本机成员级独立偏好，  */
/*  推送通知关闭时仅 UI 置灰，不覆写存储原值                                */
/* ------------------------------------------------------------------ */

const settings = ref<MonitorSettings>(loadMonitorSettings());

/* 系统通知授权状态：开关显示 = 用户偏好 ∧ 系统授权。
 * 偏好单独存（systemAuth 掉了不代表用户想关，授权恢复后开关自动回到开） */
const systemNotifyAuth = ref(true);
const pushNotifySwitch = computed({
  get: () => settings.value.pushNotify && systemNotifyAuth.value,
  set: (v: boolean) => {
    settings.value.pushNotify = v;
  },
});

function loadSettings() {
  settings.value = loadMonitorSettings();
}

function persistSettings() {
  persistMonitorSettings(settings.value);
}

/**
 * 推送通知开关：
 * - 打开：确保通知可用——系统通知被关则确认框引导去系统设置页
 *   （Android 13+ 且未授权时先弹运行时授权）；取消则回退开关。
 * - 关闭：保存偏好后，若系统通知仍开启则引导去系统设置一并关闭（主流 App 行为）。
 *   只做本机 UI 门控（离线警告行置灰），不覆写 offlinePushEnabled 存储原值。
 */
async function onPushNotifyChange() {
  if (!settings.value.pushNotify) {
    persistSettings();
    // 本机推送开关变化即时同步壳轮询配置（兜底态副文/告警门控实时生效）
    syncKeepAliveConfig();
    // 本机推送关 = 服务端不再对本机下发 HMS 离线推送（阶段二）
    unbindHmsPushToken();
    guideOffSystemNotification();
    return;
  }
  const ok = await ensureNotificationEnabled();
  if (ok) {
    persistSettings();
    syncKeepAliveConfig();
    // 重新开闸：若此前解绑过，恢复 HMS Token 上报（幂等，非华为机静默跳过）
    syncHmsPushToken();
    return;
  }
  settings.value.pushNotify = false;
  persistSettings();
  uni.showToast({ title: '需在系统设置中允许通知后再开启', icon: 'none' });
}

/** 哭声提醒请求进行中：禁用开关防并发（旧失败回滚盖掉新状态） */
const cryAlertSaving = ref(false);
/** 请求序号：仅最新一次请求允许回滚，防旧请求迟到失败误回滚 */
let cryAlertSeq = 0;

/**
 * 哭声提醒（设备级总闸，仅所有者可见，设计规范 v1.1.38）：
 * 开关切服务端 /api/baby/settings（失败回滚 + toast），同时同步本地偏好
 * （设备详情页监测设置卡同读一份）。不受「推送通知」关闭联动置灰。
 */
function onCryAlertChange() {
  if (cryAlertSaving.value)
    return;
  const next = settings.value.cryAlert;
  const seq = ++cryAlertSeq;
  cryAlertSaving.value = true;
  persistSettings();
  updateDeviceSettings({ cryAlertEnabled: next }).catch((e) => {
    if (seq !== cryAlertSeq)
      return;
    settings.value.cryAlert = !next;
    persistSettings();
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  }).finally(() => {
    if (seq === cryAlertSeq)
      cryAlertSaving.value = false;
  });
}

/** onShow 从服务端拉设备级真值（其他端可能改过），失败保持本地值不阻塞 */
function syncCryAlertFromServer() {
  fetchDeviceSettings().then((s) => {
    if (s && typeof s.cryAlertEnabled === 'boolean') {
      settings.value.cryAlert = s.cryAlertEnabled;
      persistSettings();
    }
  }).catch(() => {});
}

/* ------------------------------------------------------------------ */
/*  后台守护（v1.1.38：详情收进 27 二级页，本页只留一行入口 + 三态右值）   */
/* ------------------------------------------------------------------ */

/** 后台守护分区仅 Android 显示（iOS 走 Background Modes audio；工具层已隔离） */
const keepAliveAvailable = isKeepAliveAvailable();

/** 前台服务实时状态：onShow 重查（用户可能刚在系统里强停过本应用） */
const keepAliveRunning = ref(false);

/** 电池优化白名单状态：进 27 页后由二级页管理，本页不再直接操作 */
const guardState = computed<'off' | 'running' | 'interrupted'>(() => {
  if (!settings.value.keepAlive)
    return 'off';
  return keepAliveRunning.value ? 'running' : 'interrupted';
});

/** 顶部琥珀提示条（28 板）：仅 Android 且守护要求开启但前台服务已中断时显示 */
const guardAlertVisible = computed(() => keepAliveAvailable && guardState.value === 'interrupted');

function goBackgroundGuard() {
  uni.navigateTo({ url: '/pages/background-guard/index' });
}

/* ------------------------------------------------------------------ */
/*  开发者选项（连续点击"关于与帮助"5 次开启，每次进入页面重新隐藏）       */
/* ------------------------------------------------------------------ */

const devVisible = ref<boolean>(false);
let devTaps = 0;
let devTapTimer: ReturnType<typeof setTimeout> | null = null;

function onAboutTap() {
  devTaps++;
  if (devTapTimer)
    clearTimeout(devTapTimer);
  devTapTimer = setTimeout(() => {
    devTaps = 0;
  }, 1500);
  if (devTaps >= 5) {
    devVisible.value = true;
    devTaps = 0;
    uni.showToast({ title: '已开启开发者选项', icon: 'none' });
  }
}

/**
 * 调试模式（方案-开发自测Web调试台与Debugger模式.md §5.4）：
 * 开启后服务端调试台的 bypassThrottle 标记才会被本地通知通路采纳
 * （60s 节流旁路 + 前台弹窗 + 序号堆叠），并显示首页诊断条。
 * 纯内存态，重启 App 自动归零。
 */
function onDebugModeChange(v: boolean) {
  setDebugMode(v);
  uni.showToast({ title: v ? '调试模式已开启' : '调试模式已关闭', icon: 'none' });
}

/** 复制 owner Token 供 Web 调试台鉴权（页面不展示明文、不打印 console） */
function copyDebugToken() {
  const token = getFamilyOwner()?.token;
  if (!token) {
    uni.showToast({ title: '无可用 Token', icon: 'none' });
    return;
  }
  uni.setClipboardData({
    data: token,
    success: () => uni.showToast({ title: '已复制，请勿外泄', icon: 'none' }),
  });
}

/* ------------------------------------------------------------------ */
/*  导航与操作                                                          */
/* ------------------------------------------------------------------ */

function goPairing() {
  uni.navigateTo({ url: '/pages/pairing/index' });
}

/* ------------------------------------------------------------------ */
/*  家庭共享（设计板 19 / CR-01 成员制）：管理页 pages/family-share       */
/* ------------------------------------------------------------------ */

/** 分享行右值（板05）：owner 显示 N/6；成员不显示分享行 */
const familyQuotaText = ref('');

function refreshFamilyQuota() {
  if (!hasPairedDevice.value || getFamilyRole() !== 'owner') {
    familyQuotaText.value = '';
    return;
  }
  fetchFamilyOverview().then((data) => {
    familyQuotaText.value = `${data.quota.used}/${data.quota.max}`;
  }).catch(() => {
    familyQuotaText.value = '';
  });
}

/** 分享给家人 → 成员管理页（owner 管理成员/出码/邀请） */
function onShareTap() {
  uni.navigateTo({ url: '/pages/family-share/index' });
}

function goBLETest() {
  uni.navigateTo({ url: '/pages/ble-test/index' });
}

function goCollect() {
  uni.navigateTo({ url: '/pages/collect/index' });
}

/** 设备卡 → 设备详情页（规范 5.5）：重命名/监测设置/解除配对都在详情页 */
function onDeviceTap() {
  uni.navigateTo({ url: '/pages/device-detail/index' });
}

/** 未配对时设备行即配对入口（与首页空态口径一致） */
function onDeviceRowTap() {
  if (!hasPairedDevice.value) {
    goPairing();
    return;
  }
  onDeviceTap();
}

/** 添加新设备（仅所有者，守 D-01 单设备）：已配对时置灰不可点 */
function onAddDeviceTap() {
  if (hasPairedDevice.value)
    return;
  goPairing();
}

/* ------------------------------------------------------------------ */
/*  账号入口（v1.1.38：跳账号管理/个人资料二级页 pages/account）           */
/* ------------------------------------------------------------------ */

const familyRole = ref<'owner' | 'member' | 'none'>('none');
const accountName = ref('');

function refreshAccount() {
  familyRole.value = getFamilyRole();
  accountName.value = getFamilyMember()?.name || getFamilyOwner()?.name || '';
}

/** 账号行右值（板05/29/30：所有者「称呼 · 所有者」；成员「称呼 · 家庭成员」） */
const accountText = computed(() => {
  if (familyRole.value === 'owner')
    return accountName.value ? `${accountName.value} · 所有者` : '所有者';
  if (familyRole.value === 'member')
    return accountName.value ? `${accountName.value} · 家庭成员` : '家庭成员';
  return '';
});

/** 账号行 → 账号管理（owner）/ 个人资料（member）二级页 */
function onAccountTap() {
  if (familyRole.value === 'none') {
    uni.showToast({ title: '尚未登录或加入家庭', icon: 'none' });
    return;
  }
  uni.navigateTo({ url: '/pages/account/index' });
}

/** 成员退出共享（E-13）：清成员身份与配对记录，回首页未登录态 */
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
    // 家庭角色响应式同步由 clearFamilyIdentity 内联完成
    clearFamilyIdentity();
    clearPairingRecords();
    uni.showToast({ title: '已退出家庭共享', icon: 'none' });
    setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
  }).catch((e) => {
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  });
}

/** 底部红字操作卡：所有者「退出登录」/ 成员「退出家庭共享」（方案 §4） */
async function onLogout() {
  if (familyRole.value === 'member') {
    onMemberExit();
    return;
  }
  if (familyRole.value === 'none')
    return;
  const ok = await showAppModal({
    title: '退出登录',
    content: '退出后将清除本机登录身份并吊销当前设备会话，其他已登录设备不受影响；配对记录与服务器地址保留。',
    confirmText: '退出登录',
    danger: true,
  });
  if (!ok)
    return;
  // 服务端吊销当前 token；失败不阻断本地收敛（token 已失效时 401 全局收敛兜底）
  logoutAccount().catch(() => {});
  // 仅清身份，保留配对记录与服务器地址（方案 §2.5：回到首页未登录态）；
  // 家庭角色响应式同步由 clearFamilyIdentity 内联完成
  clearFamilyIdentity();
  uni.showToast({ title: '已退出登录', icon: 'none' });
  setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
}

/* ------------------------------------------------------------------ */
/*  生命周期                                                            */
/* ------------------------------------------------------------------ */

// 首次进入的 loadSettings / loadDevice 由 onTabShow 统一调用
// （原先此处重复一遍，修复首进双发 /api/baby/device）

/** 进入可见时执行（原 onShow） */
function onTabShow() {
  // 先重载本地设置：从 27 页关掉「后台保活」返回时，内存里的 settings.keepAlive
  // 还是旧值 true，不重载会误判成 interrupted 弹中断警告
  loadSettings();
  // 从配对页返回时刷新配对状态与设备状态
  hasPairedDevice.value = hasLocalPairing();
  loadDevice();
  // 账号行与底部退出操作按当前家庭角色动态呈现（登录/加入/退出后回到本页即刷新）
  refreshAccount();
  // 页面可见期间持续轮询设备在线状态（防停留期间的断网/恢复不反映）
  startDevicePoll();
  // 从系统设置页返回时刷新通知授权（用户可能刚在系统里开了/关了通知）
  systemNotifyAuth.value = isNotificationAuthorized();
  // 设备级哭声提醒总闸以服务端为真值（其他端可能改过）
  syncCryAlertFromServer();
  // 从分享管理页返回时刷新成员配额（板05 右值 N/6）
  refreshFamilyQuota();
  // 前台服务运行状态重查（守护三态右值与顶部提示条依赖它）
  keepAliveRunning.value = isKeepAliveRunning();
}

/** 离开可见时执行（原 onHide）：立即停轮询，切走/进二级页零浪费 */
function onTabHide() {
  stopDevicePoll();
}

/**
 * 首次进入由 onMounted 触发（对齐原页面 onShow 时序）。
 * 不能用 watch(immediate)：它在 setup() 同步执行会命中下方声明的 TDZ。
 */
onMounted(() => {
  if (visible.value)
    onTabShow();
});

watch(visible, (v) => {
  if (v)
    onTabShow();
  else
    onTabHide();
});

onBeforeUnmount(() => {
  stopDevicePoll();
});
</script>

<template>
  <view class="page h-full">
    <view class="main gap-4">
      <!-- 页面标题（吸顶；胶囊避让必须留在本元素上，吸顶后才不钻到胶囊底下） -->
      <view class="page-header sticky-top" :style="capsuleTopGap ? { paddingTop: `${capsuleTopGap}px` } : undefined">
        <text class="page-title text-main font-bold">设置</text>
      </view>

      <!-- ========= 守护中断提示条（28 板，仅 Android 且 keepAlive 已开但服务中断） ========= -->
      <view v-if="guardAlertVisible" class="alert-strip rounded-md flex items-center" @tap="goBackgroundGuard">
        <!-- 库内 error 图标硬编码红底（不吃 currentColor），琥珀感叹号用纯 CSS 绘制 -->
        <view class="alert-strip__badge rounded-full flex flex-col items-center justify-center shrink-0">
          <view class="alert-strip__badge-bar" />
          <view class="alert-strip__badge-dot" />
        </view>
        <text class="alert-strip__text block">后台守护已中断，可能收不到提醒</text>
        <view class="flex-1" />
        <text class="alert-strip__action block">去处理 ›</text>
      </view>

      <!-- ========= 设备管理 ========= -->
      <view class="section">
        <text class="section__title block mb-2">设备管理</text>
        <view class="group bg-card rounded-lg">
          <view class="row" @tap="onDeviceRowTap">
            <view class="chip rounded-full flex items-center justify-center shrink-0" :class="hasPairedDevice ? 'chip--green' : 'chip--gray'">
              <image class="chip__icon" :src="getIcon('device', hasPairedDevice ? 'primaryDeep' : 'muted')" mode="aspectFit" />
            </view>
            <view class="row-body flex-1 ml-3">
              <text class="row-title text-main">{{ hasPairedDevice ? device.name : '未配对设备' }}</text>
              <text class="row-desc text-secondary block">{{ hasPairedDevice ? `USB 供电 · ${device.connectionText}` : '配对后可在这里查看设备状态' }}</text>
            </view>
            <view v-if="hasPairedDevice" class="online-badge rounded-pill" :class="device.isOnline ? 'online-badge--on' : 'online-badge--off'">
              {{ device.isOnline ? '在线' : '离线' }}
            </view>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
          <!-- 分享给家人（仅所有者可见，成员隐藏；右值 N/6，CR-01 成员制） -->
          <view v-if="familyRole === 'owner'" class="row" @tap="onShareTap">
            <view class="chip chip--green rounded-full flex items-center justify-center shrink-0">
              <image class="chip__icon" :src="getIcon('users', 'primaryDeep')" mode="aspectFit" />
            </view>
            <view class="row-body flex-1 ml-3">
              <text class="row-title text-main">分享给家人</text>
              <text class="row-desc text-secondary block">家人加入后可只读查看宝宝状态</text>
            </view>
            <text v-if="familyQuotaText" class="row-value text-secondary">{{ familyQuotaText }}</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
          <!-- 添加新设备（仅所有者可见）：已配对置灰守 D-01 单设备 -->
          <view v-if="familyRole === 'owner'" class="row" :class="{ 'row--disabled': hasPairedDevice }" @tap="onAddDeviceTap">
            <view class="chip chip--gray rounded-full flex items-center justify-center shrink-0">
              <image class="chip__icon" :src="getIcon('plus', hasPairedDevice ? 'muted' : 'secondary')" mode="aspectFit" />
            </view>
            <view class="row-body flex-1 ml-3">
              <text class="row-title text-main">添加新设备</text>
              <text class="row-desc text-secondary block">{{ hasPairedDevice ? '暂不支持添加第二台设备' : '通过蓝牙连接新设备' }}</text>
            </view>
            <image v-if="!hasPairedDevice" class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
        </view>
      </view>

      <!-- ========= 提醒设置 ========= -->
      <view class="section">
        <text class="section__title block mb-2">提醒设置</text>
        <view class="group bg-card rounded-lg">
          <!-- 推送通知（首行，本机接收总闸）：双行 + 副文 -->
          <view class="row">
            <view class="row-body flex-1">
              <text class="row-title text-main block">推送通知</text>
              <text class="row-desc text-secondary block">关闭后本机不再接收任何提醒</text>
            </view>
            <AppSwitch v-model="pushNotifySwitch" @change="onPushNotifyChange" />
          </view>
          <!-- 哭声提醒（设备级总闸，仅所有者可见）：走服务端真值，不受推送通知联动 -->
          <view v-if="familyRole === 'owner'" class="row">
            <view class="row-body flex-1">
              <text class="row-title text-main block">哭声提醒</text>
              <text class="row-desc text-secondary block">关闭后设备检测到哭闹不再通知任何人</text>
            </view>
            <AppSwitch v-model="settings.cryAlert" :disabled="cryAlertSaving" @change="onCryAlertChange" />
          </view>
          <!-- 离线警告推送：推送通知关闭时置灰（开关禁用，不改存储原值）。
               置灰只作用文案区：整行 opacity 会与开关禁用态自带的 0.5 叠乘成 0.225 过暗 -->
          <view class="row" :class="{ 'row--dim-body': !pushNotifySwitch }">
            <view class="row-body flex-1">
              <text class="row-title text-main block">离线警告推送</text>
              <text class="row-desc text-secondary block">关闭后不再接收设备离线提醒</text>
            </view>
            <AppSwitch v-model="settings.offlinePushEnabled" :disabled="!pushNotifySwitch" @change="persistSettings" />
          </view>
          <!-- 后台守护（仅 Android）：单行入口 → 27 二级页，三态右值 -->
          <view v-if="keepAliveAvailable" class="row" @tap="goBackgroundGuard">
            <text class="row-title text-main">后台守护</text>
            <view class="flex-1" />
            <text class="row-value" :class="`row-value--guard-${guardState}`">
              {{ guardState === 'off' ? '已关闭' : (guardState === 'running' ? '运行中' : '已中断') }}
            </text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
        </view>
      </view>

      <!-- ========= 通用 ========= -->
      <view class="section">
        <text class="section__title block mb-2">通用</text>
        <view class="group bg-card rounded-lg">
          <view class="row" @tap="onAccountTap">
            <text class="row-title text-main">{{ familyRole === 'member' ? '个人资料' : '账号管理' }}</text>
            <view class="flex-1" />
            <text class="row-value text-secondary">{{ accountText }}</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
          <view class="row" @tap="onAboutTap">
            <text class="row-title text-main">关于与帮助</text>
            <view class="flex-1" />
            <text class="row-value text-secondary">v1.2.0</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
        </view>
      </view>

      <!-- ========= 退出操作（独立卡、居中红字，与通用卡分离降低误触） ========= -->
      <view v-if="familyRole !== 'none'" class="section">
        <view class="group bg-card rounded-lg row row--center" @tap="onLogout">
          <text class="logout-text">{{ familyRole === 'member' ? '退出家庭共享' : '退出登录' }}</text>
        </view>
        <text v-if="familyRole === 'member'" class="footnote text-secondary block">家庭成员为只读成员，不可管理设备与其他成员。</text>
      </view>

      <!-- ========= 开发者选项（隐藏） ========= -->
      <view v-if="devVisible" class="section">
        <text class="section__title block mb-2">开发者选项</text>
        <view class="group bg-card rounded-lg">
          <view class="row" @tap="goBLETest">
            <text class="row-title text-main">BLE 串口测试</text>
            <view class="flex-1" />
            <text class="row-value text-secondary">蓝牙收发调试</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
          <view class="row" @tap="goCollect">
            <text class="row-title text-main">哭声数据采集</text>
            <view class="flex-1" />
            <text class="row-value text-secondary">Edge Impulse 训练数据</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
          <!-- 调试模式：配合 server /debug 调试台验证推送全链路（方案 §5.4） -->
          <view class="row">
            <view class="row-body flex-1">
              <text class="row-title text-main block">调试模式（高频推送）</text>
              <text class="row-desc text-secondary block">绕过 60 秒推送节流并显示诊断条，重启自动关闭</text>
            </view>
            <AppSwitch v-model="isDebugMode" @change="onDebugModeChange" />
          </view>
          <view v-if="familyRole === 'owner'" class="row" @tap="copyDebugToken">
            <text class="row-title text-main">复制调试 Token</text>
            <view class="flex-1" />
            <text class="row-value text-secondary">供 Web 调试台使用</text>
            <image class="row-arrow" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
          </view>
        </view>
      </view>
    </view>

    <!-- 底部导航与全局弹框由主壳 pages/home/index.vue 统一挂载（唯一实例） -->
  </view>
</template>

<style lang="scss" scoped>
.page {
  @include page-layout;
  box-sizing: border-box;
  padding: rpx(20); // 基础页边距（设计稿屏幕左右边距 20px）
  padding-top: 0; // 状态栏避让移入吸顶 .page-header 自身（滚动吸顶后由它的不透明背景盖住状态栏区域）
  // 单页壳：高度由 .tab-panel 决定，scroll 收敛在本层（吸顶依赖它）
  height: 100%;
}

.main {
  @include main-layout;
  padding-top: 12rpx;
  @include pb-safe(160rpx);
}

.page-header {
  // 吸顶（.sticky-top 原子类）：页面在 .page 内滚动，大标题固定不随内容滚走。
  // 状态栏避让放进自身 padding（原 .page 的避让 + .main 的 12rpx 间距，数值不变只挪位置），
  // 吸顶后不透明背景盖住状态栏区域
  padding-top: var(--status-bar-height);
}

.page-title {
  @include page-title;
}

.section__title {
  @include section-title;
  padding-left: 4rpx;
}

/* ------------------------------------------------------------------ */
/*  守护中断提示条（28 板：琥珀浅底 r12 高 36px，整条可点 → 27）          */
/* ------------------------------------------------------------------ */
.alert-strip {
  gap: rpx(8);
  height: rpx(36);
  padding: 0 rpx(12);
  background-color: $color-amber-soft;

  // 琥珀圆 + 白色竖线/圆点感叹号（纯 CSS，同 27 页 off 态白横线的实现口径）；
  // gap 让竖线与圆点分离，无间距会粘连成一条竖线
  &__badge {
    gap: rpx(2);
    width: rpx(14);
    height: rpx(14);
    background-color: $color-amber;
  }

  &__badge-bar {
    width: rpx(2);
    height: rpx(5);
    border-radius: rpx(1);
    background-color: $color-white;
  }

  &__badge-dot {
    width: rpx(2);
    height: rpx(2);
    border-radius: 50%;
    background-color: $color-white;
  }

  &__text {
    font-size: rpx(12);
    font-weight: 500;
    color: $color-amber-ink;
  }

  &__action {
    font-size: rpx(12);
    font-weight: 600;
    color: $color-amber-ink;
  }
}

/* ------------------------------------------------------------------ */
/*  卡片分组与行                                                        */
/* ------------------------------------------------------------------ */
.group {
  box-shadow: $shadow-card;
}

.row {
  // 分组列表行统一自 list-item.scss 的 list-row（含行间分割线，分割线色为 $color-divider）
  @include list-row;

  &--center {
    justify-content: center;
  }

  // 置灰行（D-01 已配对的「添加新设备」）：仅降透明度，不裁剪触控外的内容
  &--disabled {
    opacity: 0.45;
  }

  // 含禁用开关的置灰行（推送通知关闭时的「离线警告推送」）：透明度只作用于
  // 文案区，开关自身的 switch--disabled(0.5) 独立生效——两者叠乘会过暗
  &--dim-body .row-body {
    opacity: 0.45;
  }
}

.row-body {
  min-width: 0;
  margin-right: 16rpx;
}

.row-title {
  font-size: 30rpx;
  font-weight: 500;
}

.row-desc {
  margin-top: 6rpx;
  font-size: 24rpx;
}

.row-value {
  font-size: 26rpx;

  // 后台守护三态右值（板05）：已关闭灰 / 运行中绿 / 已中断琥珀
  &--guard-off {
    color: $color-text-secondary;
  }

  &--guard-running {
    color: $color-primary-deep;
  }

  &--guard-interrupted {
    color: $color-amber-ink;
  }
}

.row-arrow {
  width: 28rpx;
  height: 28rpx;
  margin-left: 8rpx;
}

/* ------------------------------------------------------------------ */
/*  在线徽章 / 行首图标圆                                               */
/* ------------------------------------------------------------------ */
.online-badge {
  padding: 6rpx 20rpx;
  font-size: 22rpx;
  font-weight: 500;

  &--on {
    color: $color-primary-deep;
    background-color: $color-primary-soft;
  }

  &--off {
    color: $color-warm-gray;
    background-color: $color-card-soft;
  }
}

.chip {
  width: 64rpx;
  height: 64rpx;

  // 分享给家人：浅绿圆（板05）
  &--green {
    background-color: $color-primary-soft;
  }

  // 添加新设备：中性灰圆
  &--gray {
    background-color: $color-card-soft;
  }

  &__icon {
    width: 28rpx;
    height: 28rpx;
  }
}

.logout-text {
  font-size: 30rpx;
  font-weight: 500;
  color: $color-danger;
}

.footnote {
  margin-top: 16rpx;
  padding: 0 4rpx;
  font-size: 22rpx; // 11px 弱灰脚注（板05 成员版）
}
</style>
