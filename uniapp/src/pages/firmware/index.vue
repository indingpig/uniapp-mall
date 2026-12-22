<script setup lang="ts">
import type { DeviceData, OtaStateData } from '@/api/baby';
import type { PushProgress } from '@/utils/firmwarePush';
import { onHide, onShow } from '@dcloudio/uni-app';
import { computed, onBeforeUnmount, ref } from 'vue';
import { fetchDevice, triggerFirmwareOta } from '@/api/baby';
import { CACHE_KEY } from '@/constants/cache';
import { familyErrorMessage, getFamilyRole } from '@/utils/family';
import { abortLocalPush, downloadFirmwareLocal, ensureDeviceToken, fetchFirmwareManifest, probeDevice, pushFirmwareToDevice, waitForVersion } from '@/utils/firmwarePush';
import { getIcon } from '@/utils/icons';

/* ------------------------------------------------------------------ */
/*  固件版本详情（设计板 33 / 规范 v1.1.41 §5.10，二级页无 TabBar）       */
/*  七大状态：latest → checking → available → running → done | failed   */
/*  （+ 设备离线态），运行态对齐服务端 otaStore 状态机，进度以 1.5s 轮询  */
/*  /device 为准；onHide 停轮询，onShow 由 otaState 自动续接。          */
/*  检查更新直接复调 GET /api/baby/device（manifest 按 mtime 实时感知    */
/*  新发版），服务端禁止再造 /ota/check。                                */
/* ------------------------------------------------------------------ */

type PageState = 'latest' | 'checking' | 'available' | 'running' | 'success' | 'failed' | 'offline';

const device = ref<DeviceData>({ name: '婴儿监护器', connectionText: '', signalStrength: 0, isOnline: false });

const pageState = ref<PageState>('latest');

/** 手动检查期间暂存的解析结果（最少展示 400ms 防闪屏，期满才落） */
let pendingState: PageState = 'latest';

/** 本机是否家庭成员（P-02 只读：成员不可进入本页，入口已挡；兜底隐藏操作区） */
const isMember = ref(false);

/** 配对记录里的设备名（BLE 广播名）与本机重命名昵称（同 17 页显示链） */
const nickname = ref('');
const pairedName = ref('');

/** 显示名：本机昵称 > 配对记录设备名 > server 设备名 */
const deviceName = computed(() => nickname.value || pairedName.value || device.value.name);

/** 上次在线时的固件版本（本地缓存，离线态展示「上次版本」，§5.10①） */
const lastFwVersion = ref('');

/** 当前展示版本：在线用真值；离线回落缓存 */
const fwDisplay = computed(() => device.value.fwVersion || lastFwVersion.value || '');

/** 旧固件（在线但未上报版本号）：不支持远程升级（§5.10⑤） */
const isLegacy = computed(() => device.value.isOnline && !device.value.fwVersion);

/** 可用更新（owner 视角；成员不可进入本页，兜底只在操作区 gating） */
const firmwareUpdate = computed(() => device.value.firmwareUpdate ?? null);

/* ------------------------------------------------------------------ */
/*  OTA 运行态与快照（§5.10②：触发前留档，成功/失败页展示 from → to）    */
/* ------------------------------------------------------------------ */

const ota = ref({ state: 'idle' as OtaStateData['state'], percent: 0, error: null as string | null });

const snapshot = ref({ fromVersion: '', targetVersion: '', notes: '', publishedAt: 0 });

/** 本会话是否亲历过升级进行态：刚进页读到历史 done/failed 一律不进结果页 */
const sawRunning = ref(false);

/** 服务端失败码 → 用户可读文案（§5.10⑦） */
const OTA_ERROR_TEXT: Record<string, string> = {
  device_no_response: '设备未响应升级指令',
  reboot_timeout: '设备重启后未回连，请检查设备电源与网络',
  download_aborted: '固件下载中断',
  sha256_mismatch: '固件校验失败，设备已拒绝刷写并恢复监护',
  content_length_mismatch: '固件下载校验失败',
  device_reported_failure: '设备报告升级失败',
  sha256_selftest: '设备哈希模块自检失败',
};

const failReason = ref('');
/** 服务端原始错误码（OTA_ERROR_TEXT 映射后的兜底证据，排障用） */
const errorCode = ref('');

/** 建议排查（§5.10⑦：3 条编号人类语言建议） */
const FAIL_TIPS = [
  '确认设备供电稳定，升级过程中请勿拔掉电源',
  '确认设备与路由器距离适中、Wi-Fi 信号良好',
  '稍候片刻后点「重新尝试升级」，多数问题可自动恢复',
];

/** 三步状态条标签（§5.10 状态 5：① 下发指令 → ② 下载传输 → ③ 校验重启） */
const STEP_LABELS = ['下发指令', '下载传输', '校验重启'];

const runningStep = computed(() => (ota.value.state === 'triggered' ? 1 : ota.value.state === 'downloading' ? 2 : 3));

const runningTitle = computed(() => {
  switch (ota.value.state) {
    case 'triggered':
      return '正在下发升级指令…';
    case 'downloading':
      return '正在下载固件…';
    case 'rebooting':
      return '校验通过，设备重启中…';
    default:
      return '准备中…';
  }
});

const runningPercent = computed(() => (ota.value.state === 'rebooting' ? 100 : ota.value.percent));

const runningCtaText = computed(() => (ota.value.state === 'rebooting' ? '升级进行中（重启中）' : `升级进行中（${runningPercent.value}%）`));

/* ------------------------------------------------------------------ */
/*  局域网直推状态（不走服务端状态机，进度由手机侧真值驱动）              */
/* ------------------------------------------------------------------ */

const localPush = ref({
  active: false,
  phase: 'download' as 'download' | 'push' | 'verify',
  done: 0,
  total: 0,
  speed: 0,
});

/* 页面是否已卸载：直推的三个异步阶段（下载/推送/等版本）都靠它提前结束。
 * 不做的后果非常实际：页面销毁后下载循环仍在跑，跑完还会继续把 1.9MB
 * 推给板子 —— 用户已经离开页面，固件却在后台被刷进去了。
 * 声明位置刻意靠前：tryLocalPush 内部要用，晚声明会触发 no-use-before-define。 */
let unmounted = false;
const isCancelled = () => unmounted;

/** 速度文案：KB/s 或 MB/s */
const localSpeedText = computed(() => {
  const bps = localPush.value.speed;
  if (!bps || bps <= 0)
    return '';
  if (bps < 1024 * 1024)
    return `${Math.max(1, Math.round(bps / 1024))} KB/s`;
  return `${(bps / 1024 / 1024).toFixed(1)} MB/s`;
});

/** 阶段标题：直推时替换为更准确的三段文案（下载到手机 / 推送到设备 / 校验重启） */
const localPhaseText = computed(() => {
  switch (localPush.value.phase) {
    case 'download':
      return '正在下载固件到手机…';
    case 'push':
      return '正在推送到设备…';
    default:
      return '校验通过，设备重启中…';
  }
});

const localStatusText = computed(() => {
  if (!localPush.value.active)
    return '';
  const { done, total } = localPush.value;
  const size = `${formatSize(done)} / ${formatSize(total)}`;
  return localSpeedText.value ? `${size} · ${localSpeedText.value}` : size;
});

/** 进度头左侧标签：直推是两段（下载到手机 → 推送设备），公网通道只有下载 */
const progressLabel = computed(() => {
  if (!localPush.value.active)
    return '下载进度';
  return localPush.value.phase === 'push' ? '推送进度' : '下载进度';
});

/* ------------------------------------------------------------------ */
/*  展示辅助：版本箭头 / 更新日志拆分 / 体积与日期格式化                  */
/* ------------------------------------------------------------------ */

const snapshotRange = computed(() => (snapshot.value.fromVersion && snapshot.value.targetVersion
  ? `v${snapshot.value.fromVersion} → v${snapshot.value.targetVersion}`
  : ''));

/** 成功页「当前运行版本」：以设备真值为准，回落快照目标版本 */
const successCurrent = computed(() => device.value.fwVersion || snapshot.value.targetVersion);

/** notes 单字符串 → 绿点列表（按 \n 拆分过滤空行；空兜底单条，§5.10③） */
function splitNotes(notes?: string): string[] {
  const lines = (notes ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  return lines.length > 0 ? lines : ['常规稳定性与性能优化'];
}

const availableNotes = computed(() => splitNotes(firmwareUpdate.value?.notes));
const runningNotes = computed(() => splitNotes(snapshot.value.notes || firmwareUpdate.value?.notes));
const snapshotNotes = computed(() => splitNotes(snapshot.value.notes));

/** 字节 → 体积文案（1 位小数 MB；<1MB 显 KB，§5.10③） */
function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0)
    return '';
  if (bytes < 1024 * 1024)
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const sizeText = computed(() => formatSize(firmwareUpdate.value?.size));

const downloadCta = computed(() => (sizeText.value ? `下载并安装（${sizeText.value}）` : '下载并安装'));

const availableMeta = computed(() => [sizeText.value, device.value.isOnline ? '设备在线' : ''].filter(Boolean).join(' · '));

/** 发布日期 YYYY-MM-DD（publishedAt 为 0/缺失时隐藏，§5.10③） */
const publishedDate = computed(() => {
  const ts = firmwareUpdate.value?.publishedAt ?? 0;
  if (!ts)
    return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
});

const confirmSubtitle = computed(() => {
  const u = firmwareUpdate.value;
  if (!u)
    return '';
  const size = sizeText.value;
  return `v${fwDisplay.value || '--'} → v${u.version}${size ? `（${size}）` : ''}`;
});

/* ------------------------------------------------------------------ */
/*  数据加载与状态解析                                                  */
/* ------------------------------------------------------------------ */

function isBusy(s: OtaStateData['state']) {
  return s === 'triggered' || s === 'downloading' || s === 'rebooting';
}

function loadDevice() {
  return fetchDevice().then((d) => {
    device.value = d;
    // 在线拿到有效版本即落缓存：离线态展示「上次版本」（§5.10①）
    if (d.isOnline && d.fwVersion) {
      lastFwVersion.value = d.fwVersion;
      uni.setStorageSync(CACHE_KEY.LAST_FW_VERSION, d.fwVersion);
    }
    resolveState(d);
  });
}

/**
 * 按 /device 快照解析页面状态（进页 onShow / 检查更新 / 常态刷新共用）：
 * 进行中 → 续接 running；本会话亲历后的终态 → 结果页；
 * 否则按离线 / 有更新 / 已是最新落常态（checking 态挂起，等防闪屏期满）
 */
function resolveState(d: DeviceData) {
  // 局域网直推进行中：状态由本地流程驱动，服务端 otaState 与本流程无关
  // （直推根本不推进后端状态机）。若此时被 onShow→loadDevice 触发，
  // 读到 idle 会跳回常态、读到残留 failed 会直接误切失败页。
  if (localPush.value.active)
    return;
  const s = d.otaState;
  if (s && isBusy(s.state)) {
    enterRunning(s, d);
    return;
  }
  if (s && (s.state === 'done' || s.state === 'failed') && sawRunning.value) {
    // 本会话亲历后落定（如停留页面上轮询停摆期间完成）：直接展示结果
    applySettled(s);
    return;
  }
  pendingState = !d.isOnline ? 'offline' : (d.firmwareUpdate ? 'available' : 'latest');
  if (pageState.value !== 'checking')
    pageState.value = pendingState;
}

/** 进入/续接升级进行态（§5.10 状态 5）：允许返回，回页自动续接。
 *  @param opts.poll 是否启动服务端状态机轮询（默认 true）。
 *    局域网直推必须传 false：它不推进后端 otaState，轮询只会读到 idle/残留
 *    done/failed 并覆盖本地进度（2026-12-05 真机实证：1.5s 后跳回 available）。 */
function enterRunning(s: OtaStateData, d?: DeviceData, opts?: { poll?: boolean }) {
  sawRunning.value = true;
  ota.value = { state: s.state, percent: s.percent, error: s.error };
  const src = d ?? device.value;
  if (s.targetVersion)
    snapshot.value.targetVersion = s.targetVersion;
  // 续接进页时补齐快照：进行中设备仍报旧版本，重启后回落本地缓存
  if (!snapshot.value.fromVersion)
    snapshot.value.fromVersion = src.fwVersion || lastFwVersion.value || '';
  if (!snapshot.value.notes && src.firmwareUpdate)
    snapshot.value.notes = src.firmwareUpdate.notes ?? '';
  pageState.value = 'running';
  if (opts?.poll === false)
    stopOtaPoll();
  else
    startOtaPoll();
}

/** 终态落定（done/failed）：停轮询并切结果页 */
function applySettled(s: OtaStateData) {
  stopOtaPoll();
  ota.value = { state: s.state, percent: s.percent, error: s.error };
  if (s.state === 'done') {
    if (s.targetVersion)
      snapshot.value.targetVersion = s.targetVersion;
    pageState.value = 'success';
  }
  else {
    errorCode.value = s.error ?? '';
    failReason.value = OTA_ERROR_TEXT[s.error ?? ''] ?? `升级失败（${s.error ?? '未知原因'}）`;
    pageState.value = 'failed';
  }
}

/* ---------------- 1.5s 轮询（升级进行态进度源） ---------------- */

let otaPollTimer: ReturnType<typeof setInterval> | null = null;

function stopOtaPoll() {
  if (otaPollTimer) {
    clearInterval(otaPollTimer);
    otaPollTimer = null;
  }
}

function startOtaPoll() {
  stopOtaPoll();
  otaPollTimer = setInterval(() => {
    // 局域网直推期间不得轮询服务端状态机：直推不推进 otaState，
    // 轮询只会把本地进度覆盖成 idle/残留终态（见 enterRunning 的 poll 参数）
    if (localPush.value.active)
      return;
    fetchDevice().then((d) => {
      if (localPush.value.active)
        return;
      device.value = d;
      const s = d.otaState;
      if (!s)
        return;
      if (isBusy(s.state)) {
        ota.value = { state: s.state, percent: s.percent, error: s.error };
        return;
      }
      if (s.state === 'idle') {
        // 服务端已复位（进程重启等）：按当前设备态回常态
        stopOtaPoll();
        resolveState(device.value);
        return;
      }
      // done/failed：能走到这里必然本会话亲历过进行态（轮询仅在 running 开）
      applySettled(s);
    }).catch(() => {
      // 断网期间轮询失败：升级本身继续，等下一轮
    });
  }, 1500);
}

/* ------------------------------------------------------------------ */
/*  操作：检查更新 / 触发升级 / 刷新状态                                */
/* ------------------------------------------------------------------ */

/** 手动检查更新（§5.10：最少展示 400ms 防闪屏；无更新轻提示回态 1） */
function onCheckUpdate() {
  if (pageState.value === 'checking' || isLegacy.value || !device.value.isOnline || isMember.value)
    return;
  const prev = pageState.value;
  pageState.value = 'checking';
  const minShow = new Promise<void>(resolve => setTimeout(resolve, 400));
  Promise.all([loadDevice(), minShow]).then(() => {
    if (pageState.value !== 'checking')
      return; // 检查期间已被升级续接改写，不打断
    pageState.value = pendingState;
    if (pendingState === 'latest')
      uni.showToast({ title: '当前已是最新版本', icon: 'none' });
  }).catch(() => {
    if (pageState.value === 'checking') {
      pageState.value = prev; // 回落检查前状态（latest / available）
      uni.showToast({ title: '检查更新失败，请稍后重试', icon: 'none' });
    }
  });
}

/** 确认弹框（§5.10 状态 4，防误触；下发请求中禁止点遮罩关闭） */
const confirmVisible = ref(false);
const triggering = ref(false);

function onDownloadTap() {
  if (!firmwareUpdate.value || triggering.value || isMember.value)
    return;
  confirmVisible.value = true;
}

function closeConfirm() {
  if (triggering.value)
    return;
  confirmVisible.value = false;
}

/** 触发升级（确认弹框「开始升级」与失败页「重新尝试升级」共用）：
 *  先落快照（from 版本/更新日志），成功后进 running 并启动轮询。
 *  失败态重试时 firmwareUpdate 可能已被服务端消费为 null（断连/重启超时），
 *  仍允许直发 trigger，由服务端错误码经 toast 明确反馈（§5.10⑦ 一键重试）
 *
 *  优先走「局域网直推」：公网 wss 通道给板子的实测带宽仅 ~5.6KB/s
 *  （板子 lwIP TCP 窗口 5760、单窗口/RTT≈1s），1.9MB 要 5 分钟，必然撞上
 *  板侧 15s 断流判定与服务端 120s 重启看门狗 —— 这正是 reboot_timeout 的
 *  成因（2026-12-05 真机实证）。手机把固件下到本地再经内网推给板子，
 *  同局域网下 1.9MB 约 20 秒完成。直推不可用（不同局域网/设备未响应）时
 *  自动回退公网通道，行为与旧版一致。 */
function doTrigger() {
  const update = firmwareUpdate.value;
  if (triggering.value || isMember.value)
    return;
  if (!update && pageState.value !== 'failed')
    return;
  triggering.value = true;
  if (update) {
    snapshot.value = {
      fromVersion: fwDisplay.value || '',
      targetVersion: update.version,
      notes: update.notes ?? '',
      publishedAt: update.publishedAt ?? 0,
    };
  }
  void startUpgrade(update);
}

/** 局域网直推是否可试：设备在线且拿到了局域网 IP（deviceInfo 上报真值） */
function canTryLocalPush(): boolean {
  return Boolean(device.value.isOnline && device.value.ip);
}

async function startUpgrade(update: DeviceData['firmwareUpdate']) {
  try {
    if (canTryLocalPush() && await tryLocalPush(update))
      return; // 直推已接管（含 running/结果页的呈现）
  }
  catch (e) {
    console.warn('[OTA] 局域网直推失败，回退公网通道:', e);
  }
  // 公网通道（旧路径）：服务端下发 ota_update，设备自己拉取
  triggerFirmwareOta().then(() => {
    triggering.value = false;
    confirmVisible.value = false;
    enterRunning({
      state: 'triggered',
      targetVersion: update?.version || snapshot.value.targetVersion || null,
      percent: 0,
      error: null,
      updatedAt: Date.now(),
    });
  }).catch((e) => {
    triggering.value = false;
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  });
}

/**
 * 局域网直推：下载到手机（显速度/进度）→ 分片推设备 → 等新版本回连。
 * 返回 false 表示「未接管」（网络不可达/清单取不到），调用方回退公网通道。
 */
async function tryLocalPush(update: DeviceData['firmwareUpdate']): Promise<boolean> {
  const ip = device.value.ip ?? '';
  const targetVersion = update?.version || snapshot.value.targetVersion;
  /**
   * 直推不可用时静默回退公网通道。
   * 只写日志、**不弹 toast**：「直推跳过: xxx」是开发者视角，对最终用户是噪音
   * （而且直推失败本就该无缝回退，弹窗反而像出错了）。
   */
  const skip = (why: string) => {
    console.warn('[OTA] 直推跳过（静默回退公网）:', why);
    return false;
  };
  if (!ip || !targetVersion)
    return skip(`无IP/版本 ip=${ip} v=${targetVersion}`);

  const manifest = await fetchFirmwareManifest();
  if (!manifest || manifest.version !== targetVersion)
    return skip(`manifest异常 ${manifest?.version ?? 'null'} vs ${targetVersion}`);

  // 前置探测：设备 LAN 口是否真的可达（手机可能在别的网段/热点下）
  // 令牌走 ensureDeviceToken：本机没配过网时自动向服务端取一次并落盘
  // （2026-12-05 真机实证：只读本机缓存会恒因「本机无设备令牌」跳过直推）
  const token = await ensureDeviceToken();
  if (!token)
    return skip('无设备令牌（服务端未配置或非 owner）');
  let probe = await probeDevice(ip, token);
  /* 板子回 401 = 端点存在但令牌不匹配（服务端轮换过 / 本机缓存是旧值）。
   * 清缓存重取一次再探：不做这个，旧令牌会让我们把「鉴权失败」误判成
   * 「固件太旧没有端点」并永久跳过直推。 */
  if (probe === 'unauthorized') {
    console.warn('[OTA] 设备令牌被拒(401)，强制刷新后重试');
    const fresh = await ensureDeviceToken(true);
    if (fresh)
      probe = await probeDevice(ip, fresh);
  }
  if (probe === 'unreachable')
    return skip(`设备不可达 ${ip}`);
  if (probe === 'unauthorized')
    return skip('设备令牌无效（刷新后仍被拒）');
  if (probe === 'no_endpoint')
    return skip('当前固件无直推端点（需 ≥1.0.6）');
  console.warn('[OTA] 局域网直推接管:', ip, 'target', targetVersion);
  // 不弹开发者视角的 toast（「直推已接管」对用户无意义）；界面本身会立刻
  // 切到「正在下载固件到手机…」并显示速度，用户看到的就是正常升级流程。

  confirmVisible.value = false;
  localPush.value = { active: true, phase: 'download', done: 0, total: manifest.size, speed: 0 };
  enterRunning({
    state: 'downloading',
    targetVersion,
    percent: 0,
    error: null,
    updatedAt: Date.now(),
  }, undefined, { poll: false }); // 直推不启动服务端状态机轮询（见 enterRunning 注释）

  const onProgress = (p: PushProgress) => {
    // 已卸载就不再改 UI（页面已销毁，写 ref 既无意义还可能触发意外副作用）
    if (unmounted)
      return;
    localPush.value = { active: true, phase: p.phase, done: p.done, total: p.total, speed: p.bytesPerSec };
    /* 进度必须**单调连续**：download 与 push 是两个阶段、各自的 done 都从 0 计，
     * 直接按 p.done/p.total 映射会出现「下载到 100% → 推送立刻回 0%」的突降
     * （2026-12-05 真机实测）。这里把两段各占 50%，verify 固定在 100%。 */
    const stagePct = p.total > 0 ? Math.min(1, p.done / p.total) : 0;
    const overall = p.phase === 'download'
      ? stagePct * 50
      : p.phase === 'push' ? 50 + stagePct * 50 : 100;
    ota.value.percent = Math.min(100, Math.floor(overall));
    ota.value.state = p.phase === 'verify' ? 'rebooting' : 'downloading';
  };

  /** 已卸载 → 静默收尾（不再进下一阶段、不再改页面状态） */
  const stopped = (): boolean => {
    if (!unmounted)
      return false;
    localPush.value.active = false;
    triggering.value = false;
    return true;
  };

  try {
    // 下载与推送分开 catch：两者的失败原因完全不同（Range 下载是手机侧网络/
    // 解析问题，推送是板侧写盘问题），混在一个 catch 里只能看到泛化消息，
    // 真机排障时白跑一轮（2026-12-05 实证）
    let image: ArrayBuffer;
    try {
      image = await downloadFirmwareLocal(manifest, onProgress, isCancelled);
    }
    catch (e) {
      if (stopped())
        return true; // 取消导致的抛错不算失败，静默收尾
      const msg = (e as Error).message || String(e);
      localPush.value.active = false;
      triggering.value = false;
      console.warn('[OTA] 固件下载到手机失败:', msg);
      applyLocalFailure(`download:${msg}`.slice(0, 48));
      return true; // 已接管：错误码直接落在失败页上，肉眼可见
    }

    // 阶段交界处：下载完成但用户已离页 → 绝不能再进入刷写阶段
    if (stopped())
      return true;

    const pushed = await pushFirmwareToDevice(ip, manifest, image, onProgress, isCancelled);
    if (!pushed.ok) {
      if (stopped() || pushed.error === 'cancelled')
        return true;
      localPush.value.active = false;
      triggering.value = false;
      applyLocalFailure(pushed.error || 'push_failed');
      return true; // 已接管：呈现失败页，不回退（回退会重复刷写）
    }
    if (stopped())
      return true;

    // 成功后等板子重启并以新版本回连（wss 重连后 server 才有新 fwVersion）
    // 诊断：把轮询观察到的版本打出来，避免「明明升上去了却判超时」
    const ok = await waitForVersion(targetVersion, async () => {
      const d = await fetchDevice();
      const fw = d.fwVersion || '';
      if (fw !== targetVersion)
        console.warn('[OTA] 等待版本:', fw || '(空)', '期望', targetVersion, 'online', d.isOnline);
      return fw;
    }, 180_000, isCancelled);
    if (stopped())
      return true;
    localPush.value.active = false;
    triggering.value = false;
    if (ok) {
      snapshot.value.targetVersion = targetVersion;
      ota.value = { state: 'done', percent: 100, error: null };
      pageState.value = 'success';
      /* 只刷新设备快照与缓存，**不调 loadDevice()**：它会走 resolveState()，
       * 而直推不推进服务端 otaState（此时多半是 idle），会把刚落定的 success
       * 立刻覆盖回 'latest'（2026-12-05 实证：升级成功页 1 秒后自己消失）。 */
      void refreshDeviceSilently();
    }
    else {
      applyLocalFailure('reboot_timeout');
    }
    return true;
  }
  catch (e) {
    if (stopped())
      return true;
    const msg = (e as Error).message || String(e);
    localPush.value.active = false;
    triggering.value = false;
    console.warn('[OTA] 直推中断:', msg);
    applyLocalFailure(`local:${msg}`.slice(0, 48));
    return true;
  }
}

/** 直推失败落定：复用失败页（错误码文案表 + 原始码展示） */
function applyLocalFailure(code: string) {
  errorCode.value = code;
  failReason.value = OTA_ERROR_TEXT[code] ?? `升级失败（${code}）`;
  pageState.value = 'failed';
}

/**
 * 静默刷新设备快照：更新 device / 版本缓存，但**不触发 resolveState()**。
 * 用途：直推成功/失败已由本地流程定稿页面状态，此时任何基于服务端
 * otaState 的状态解析都会把它冲掉（直推不推进后端状态机）。
 */
async function refreshDeviceSilently() {
  try {
    const d = await fetchDevice();
    device.value = d;
    if (d.isOnline && d.fwVersion) {
      lastFwVersion.value = d.fwVersion;
      uni.setStorageSync(CACHE_KEY.LAST_FW_VERSION, d.fwVersion);
    }
  }
  catch {
    // 设备重启中接口偶发不可达：保留当前快照即可
  }
}

/** 离线态「刷新设备状态」：重拉 /device，仍在离线则静默 */
function onRefreshStatus() {
  loadDevice().catch(() => {});
}

function goBack() {
  uni.navigateBack();
}

onShow(() => {
  isMember.value = getFamilyRole() === 'member';
  nickname.value = (uni.getStorageSync(CACHE_KEY.DEVICE_NAME_OVERRIDE) as string) || '';
  const paired = uni.getStorageSync(CACHE_KEY.PAIRED_DEVICE);
  pairedName.value = paired && typeof paired === 'object' && paired.name ? paired.name : '';
  lastFwVersion.value = (uni.getStorageSync(CACHE_KEY.LAST_FW_VERSION) as string) || '';
  loadDevice().catch(() => {
    // 拉取失败（网络抖动）：设备态未知时按离线兜底，可手动「刷新设备状态」
    if (!device.value.isOnline && (pageState.value === 'latest' || pageState.value === 'available'))
      pageState.value = 'offline';
  });
});

// 离页/卸载停轮询：公网通道的升级在设备与服务端继续，回页 loadDevice 即续接
onHide(stopOtaPoll);

onBeforeUnmount(() => {
  stopOtaPoll();
  unmounted = true; // 先置位：下面 abort 期间各阶段就会自行退出
  /* 只有在「推送阶段」才需要通知板子 abort：
   *   - download 阶段：板子还没 begin（备用槽未开），无需中止
   *   - verify 阶段：镜像已推完、板子正在终检+翻槽重启，abort 反而会打断它
   * 推送中途才是真正需要收尾的窗口（否则板子停在 busy 等 45s 超时）。
   * 这是「尽力而为」：卸载时请求可能来不及发完，超时兜底仍是最后防线。 */
  if (localPush.value.phase === 'push') {
    const ip = device.value.ip ?? '';
    console.warn('[OTA] 页面卸载时正在推送, 通知板子中止');
    void abortLocalPush(ip);
  }
  localPush.value.active = false;
});
</script>

<template>
  <view class="page">
    <!-- 吸顶导航行（规范 §5.10：单行导航对齐 17 / 27 / 29） -->
    <view class="navbar sticky-top flex items-center">
      <view class="navbar__back flex items-center justify-center" @tap="goBack">
        <image class="navbar__back-icon" :src="getIcon('chevron-left', 'ink')" mode="aspectFit" />
      </view>
      <text class="navbar__title text-main font-semibold">固件版本</text>
    </view>

    <view class="flex flex-col flex-1 gap-3">
      <!-- 设备离线提示条（§5.10 状态 8：琥珀 r12；置于内容容器内与卡片同 gap 节奏） -->
      <view v-if="pageState === 'offline'" class="amber-strip flex items-center">
        <image class="amber-strip__icon" :src="getIcon('wifi-off', 'amberInk')" mode="aspectFit" />
        <text class="amber-strip__text block">设备当前离线，上线后才能检查与升级固件</text>
      </view>

      <!-- ========= 顶部主卡：已是最新 / 正在检查（含旧固件兼容态） ========= -->
      <view v-if="pageState === 'latest' || pageState === 'checking'" class="card card--hero flex flex-col items-center">
        <view class="hero__icon-wrap">
          <view class="hero__circle hero__circle--green flex items-center justify-center">
            <image
              class="hero__icon-img"
              :class="{ 'hero__icon-img--spin': pageState === 'checking' }"
              :src="getIcon(pageState === 'checking' ? 'spinner' : 'device', 'primary')"
              mode="aspectFit"
            />
          </view>
          <view v-if="pageState === 'latest' && !isLegacy" class="hero__badge flex items-center justify-center">
            <image class="hero__badge-img" :src="getIcon('check', 'white')" mode="aspectFit" />
          </view>
        </view>
        <text class="hero__title text-main font-bold block">
          {{ pageState === 'checking' ? '正在检查更新…' : (fwDisplay ? `v${fwDisplay}` : '--') }}
        </text>
        <!-- 检查中不渲染「已是最新」胶囊（结果未定），改显当前版本与核对提示 -->
        <template v-if="pageState === 'checking'">
          <text class="hero__meta text-secondary block">当前版本 {{ fwDisplay ? `v${fwDisplay}` : '--' }}</text>
          <text class="hero__meta text-secondary block">正在向服务器核对最新可用固件</text>
        </template>
        <template v-else-if="!isLegacy">
          <view class="pill pill--green">
            <text class="pill__text block">已是最新版本</text>
          </view>
          <text class="hero__meta text-secondary block">设备运行正常 · 刚刚检查</text>
        </template>
        <text v-else class="hero__meta hero__meta--legacy text-secondary block">当前旧版固件暂不支持远程升级，请通过串口烧录更新</text>
      </view>

      <!-- ========= 发现新版本（§5.10 状态 3） ========= -->
      <view v-else-if="pageState === 'available'" class="card card--hero flex flex-col items-center">
        <view class="hero__icon-wrap">
          <view class="hero__circle hero__circle--amber flex items-center justify-center">
            <image class="hero__icon-img" :src="getIcon('download', 'amberInk')" mode="aspectFit" />
          </view>
        </view>
        <text class="hero__title text-main font-bold block">发现新版本 v{{ firmwareUpdate?.version }}</text>
        <text class="hero__meta text-secondary block">当前 v{{ fwDisplay || '--' }} → v{{ firmwareUpdate?.version }}</text>
        <view class="pill pill--amber">
          <text class="pill__text pill__text--amber block">建议更新</text>
        </view>
        <text class="hero__meta text-secondary block">{{ availableMeta }}</text>
      </view>

      <!-- ========= 下载与安装中（OTA 进行态：百分比 + 三步状态条） ========= -->
      <template v-else-if="pageState === 'running'">
        <view class="card card--hero flex flex-col items-center">
          <view class="hero__icon-wrap">
            <view class="hero__circle hero__circle--green flex items-center justify-center">
              <view class="hero__spin-ring" />
              <image class="hero__icon-img" :src="getIcon('download', 'primary')" mode="aspectFit" />
            </view>
          </view>
          <text class="hero__title text-main font-bold block">{{ localPush.active ? localPhaseText : runningTitle }}</text>
          <!-- 进度头行：左进度标签 + 右深绿百分比（设计稿口径），不放大号居中数字 -->
          <view class="progress-head flex items-center">
            <text class="progress-head__label text-secondary block">{{ progressLabel }}</text>
            <view class="flex-1" />
            <text class="progress-head__value block">{{ runningPercent }}%</text>
          </view>
          <view class="progress">
            <view class="progress__fill" :style="{ width: `${runningPercent}%` }" />
          </view>
          <!-- 局域网直推：真实字节数与实时速度（公网通道拿不到设备侧真值，不显示） -->
          <text v-if="localPush.active && localStatusText" class="progress-hint text-secondary block">{{ localStatusText }}</text>
          <view class="steps flex items-center justify-center">
            <template v-for="(label, i) in STEP_LABELS" :key="label">
              <view v-if="i > 0" class="steps__line" :class="{ 'steps__line--done': runningStep >= i + 1 }" />
              <view class="steps__item flex flex-col items-center">
                <view
                  class="steps__dot rounded-full flex items-center justify-center"
                  :class="runningStep > i + 1 ? 'steps__dot--done' : (runningStep === i + 1 ? 'steps__dot--active' : 'steps__dot--todo')"
                >
                  <!-- 已完成步显白色对勾，进行中/未开始显数字 -->
                  <image v-if="runningStep > i + 1" class="steps__check" :src="getIcon('check', 'white')" mode="aspectFit" />
                  <text v-else class="steps__num block">{{ i + 1 }}</text>
                </view>
                <text
                  class="steps__label block"
                  :class="runningStep >= i + 1 ? 'text-main' : 'text-muted'"
                >
                  {{ label }}
                </text>
              </view>
            </template>
          </view>
        </view>
        <view class="amber-strip flex items-center">
          <!-- 不断电提示：琥珀圆底白色感叹号（纯 CSS，同 background-guard 感叹号画法） -->
          <view class="amber-strip__exclaim rounded-full flex flex-col items-center justify-center shrink-0">
            <view class="amber-strip__exclaim-bar" />
            <view class="amber-strip__exclaim-dot" />
          </view>
          <text class="amber-strip__text block">请确保供电稳定，升级过程中切勿断电</text>
        </view>
        <view class="card">
          <text class="card__title text-main font-bold block">更新内容</text>
          <view v-for="line in runningNotes" :key="line" class="note-item flex items-start">
            <view class="note-item__dot rounded-full shrink-0" />
            <text class="note-item__text text-main block">{{ line }}</text>
          </view>
        </view>
      </template>

      <!-- ========= 升级成功（§5.10 状态 6：done） ========= -->
      <view v-else-if="pageState === 'success'" class="card card--hero flex flex-col items-center">
        <view class="hero__halo flex items-center justify-center">
          <view class="hero__circle hero__circle--green flex items-center justify-center">
            <image class="hero__icon-img" :src="getIcon('check', 'primaryDeep')" mode="aspectFit" />
          </view>
        </view>
        <text class="hero__title text-main font-bold block">升级成功</text>
        <text class="hero__meta text-secondary block">设备已重启并恢复正常监护</text>
        <view v-if="snapshotRange" class="pill pill--green">
          <text class="pill__text block">{{ snapshotRange }}</text>
        </view>
      </view>

      <!-- ========= 升级失败（§5.10 状态 7：failed，珊瑚红仅此态使用） ========= -->
      <view v-else-if="pageState === 'failed'" class="card card--hero flex flex-col items-center">
        <view class="hero__icon-wrap">
          <view class="hero__circle hero__circle--red flex items-center justify-center">
            <image class="hero__icon-img" :src="getIcon('error')" mode="aspectFit" />
          </view>
        </view>
        <text class="hero__title hero__title--fail block">升级未能完成</text>
        <text class="hero__meta text-secondary block">{{ failReason }}</text>
        <text v-if="errorCode" class="hero__code text-secondary block">错误码 {{ errorCode }}</text>
        <view v-if="fwDisplay" class="pill pill--gray">
          <text class="pill__text pill__text--gray block">当前仍运行 v{{ fwDisplay }}</text>
        </view>
      </view>

      <!-- ========= 设备离线（§5.10 状态 8：灰化版本卡） ========= -->
      <view v-else-if="pageState === 'offline'" class="card card--hero flex flex-col items-center">
        <view class="hero__icon-wrap">
          <view class="hero__circle hero__circle--gray flex items-center justify-center">
            <image class="hero__icon-img" :src="getIcon('device', 'disabled')" mode="aspectFit" />
          </view>
        </view>
        <text class="hero__title text-main font-bold block">{{ fwDisplay ? `v${fwDisplay}` : '--' }}</text>
        <view class="pill pill--gray">
          <text class="pill__text pill__text--gray block">设备离线</text>
        </view>
        <text v-if="lastFwVersion && fwDisplay" class="hero__meta text-secondary block">上次在线版本 v{{ lastFwVersion }}</text>
      </view>

      <!-- ========= 固件信息卡（已是最新 / 检查中 / 设备离线三态展示：
           checking 不卸载，防「检查更新」时下半屏整块消失闪跳） ========= -->
      <view v-if="pageState === 'latest' || pageState === 'checking' || pageState === 'offline'" class="card">
        <text class="card__title text-main font-bold block">固件信息</text>
        <view class="info-row">
          <text class="info-row__label text-secondary">所属设备</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">{{ deviceName }}</text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">当前版本</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">{{ fwDisplay ? `v${fwDisplay}` : '--' }}</text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">设备状态</text>
          <view class="flex-1" />
          <text class="info-row__value block" :class="device.isOnline ? 'text-primary-deep' : 'text-secondary'">
            {{ device.isOnline ? '在线 · 运行正常' : '离线' }}
          </text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">升级方式</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">{{ isLegacy ? '串口烧录' : '远程升级（OTA）' }}</text>
        </view>
      </view>

      <!-- ========= 更新内容卡（发现新版本：日期 + 绿点日志 + 体积/校验） ========= -->
      <view v-else-if="pageState === 'available'" class="card">
        <view class="flex items-start">
          <text class="card__title text-main font-bold block">更新内容</text>
          <view class="flex-1" />
          <text v-if="publishedDate" class="card__aside text-secondary block">{{ publishedDate }}</text>
        </view>
        <view v-for="line in availableNotes" :key="line" class="note-item flex items-start">
          <view class="note-item__dot rounded-full shrink-0" />
          <text class="note-item__text text-main block">{{ line }}</text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">安装包大小</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">{{ sizeText || '--' }}</text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">完整性保护</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">SHA-256 自动校验</text>
        </view>
      </view>

      <!-- ========= 升级须知（发现新版本态说明卡） ========= -->
      <view v-if="pageState === 'available'" class="notice">
        <text class="notice__line block">升级约需 1 分钟，期间设备会重启并短暂离线</text>
        <text class="notice__line block">升级由服务器统一下发，完成后设备自动恢复监护</text>
      </view>

      <!-- ========= 本次已更新内容（升级成功） ========= -->
      <view v-else-if="pageState === 'success'" class="card">
        <text class="card__title text-main font-bold block">本次已更新内容</text>
        <view v-for="line in snapshotNotes" :key="line" class="note-item flex items-start">
          <view class="note-item__dot rounded-full shrink-0" />
          <text class="note-item__text text-main block">{{ line }}</text>
        </view>
        <view class="info-row">
          <text class="info-row__label text-secondary">当前运行版本</text>
          <view class="flex-1" />
          <text class="info-row__value text-main block">v{{ successCurrent }} · 已是最新</text>
        </view>
      </view>

      <!-- ========= 建议排查（升级失败） ========= -->
      <view v-else-if="pageState === 'failed'" class="card">
        <text class="card__title text-main font-bold block">建议排查</text>
        <view v-for="(tip, i) in FAIL_TIPS" :key="tip" class="tip-item flex items-start">
          <view class="tip-item__num rounded-full flex items-center justify-center shrink-0">
            <text class="tip-item__num-text block">{{ i + 1 }}</text>
          </view>
          <text class="tip-item__text text-main block">{{ tip }}</text>
        </view>
      </view>

      <!-- ========= Wi-Fi OTA 说明卡（已是最新 / 检查中，设计稿屏 1/2） ========= -->
      <view v-if="pageState === 'latest' || pageState === 'checking'" class="notice">
        <text class="notice__line block">固件由设备通过 Wi-Fi 自动下载并完成校验，手机无需保持蓝牙连接</text>
        <text class="notice__line block">升级过程约 1 分钟，期间设备将短暂离线并自动重启恢复监护</text>
      </view>

      <!-- ========= 底部操作区（成员只读不展示，P-02） ========= -->
      <view v-if="!isMember" class="cta flex flex-col items-center">
        <template v-if="pageState === 'latest'">
          <AppButton size="cta" :disabled="isLegacy" @tap="onCheckUpdate">
            <image class="cta__icon" :src="getIcon('refresh', 'white')" mode="aspectFit" />检查更新
          </AppButton>
        </template>
        <template v-else-if="pageState === 'checking'">
          <AppButton size="cta" disabled>
            <view class="cta__spin" />正在检查…
          </AppButton>
        </template>
        <template v-else-if="pageState === 'available'">
          <AppButton size="cta" @tap="onDownloadTap">
            <image class="cta__icon" :src="getIcon('download', 'white')" mode="aspectFit" />{{ downloadCta }}
          </AppButton>
          <text class="cta__link block" @tap="onCheckUpdate">重新检查更新</text>
        </template>
        <template v-else-if="pageState === 'running'">
          <AppButton size="cta" disabled>
            {{ runningCtaText }}
          </AppButton>
          <!-- 文案必须与实际语义一致：
               公网通道由设备自己拉取，退出页面不中断；
               局域网直推由本页 JS 循环驱动，**退出即中断**（板子会靠 45s
               会话空闲超时自愈），所以必须请用户留在本页。 -->
          <text class="cta__hint text-secondary block">
            {{ localPush.active ? '请留在本页并保持 App 在前台，离开会中断本机推送' : '离开此页面不会中断升级，稍后可回来查看结果' }}
          </text>
        </template>
        <template v-else-if="pageState === 'success'">
          <AppButton size="cta" @tap="goBack">
            完成，返回设备详情
          </AppButton>
        </template>
        <template v-else-if="pageState === 'failed'">
          <AppButton size="cta" :disabled="triggering" @tap="doTrigger">
            <image class="cta__icon" :src="getIcon('refresh', 'white')" mode="aspectFit" />{{ triggering ? '正在下发…' : '重新尝试升级' }}
          </AppButton>
          <AppButton size="cta" variant="secondary" class="cta__secondary" @tap="goBack">
            暂不升级，返回
          </AppButton>
        </template>
        <template v-else-if="pageState === 'offline'">
          <AppButton size="cta" disabled>
            设备离线，暂不可升级
          </AppButton>
          <text class="cta__link block" @tap="onRefreshStatus">刷新设备状态</text>
        </template>
      </view>
    </view>

    <!-- ========= 升级确认弹框（§5.10 状态 4，基底同 25/32：遮罩 + 白卡 w334 r20 严格垂直居中） ========= -->
    <view v-if="confirmVisible" class="mask" @tap="closeConfirm">
      <view class="confirm" @tap.stop>
        <text class="confirm__title text-main block">确认升级固件</text>
        <text class="confirm__subtitle text-secondary block">{{ confirmSubtitle }}</text>
        <view class="confirm__notes">
          <text class="confirm__line text-main block">升级约需 1 分钟，期间设备会重启并短暂离线</text>
          <text class="confirm__line text-main block">升级完成后设备将自动恢复监护</text>
        </view>
        <view class="confirm__strip">
          <text class="confirm__strip-text block">请确保供电稳定，升级过程中切勿断电</text>
        </view>
        <view class="confirm__actions">
          <AppButton class="flex-1" variant="secondary" size="quick" :disabled="triggering" @tap="confirmVisible = false">
            取消
          </AppButton>
          <AppButton class="flex-1" size="quick" :disabled="triggering" @tap="doTrigger">
            {{ triggering ? '下发中…' : '开始升级' }}
          </AppButton>
        </view>
      </view>
    </view>
  </view>
</template>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: rpx(20); // 基础页边距（设计稿屏幕左右边距 20px）
  padding-top: 0; // 状态栏避让移入吸顶 navbar 自身
  @include pb-safe(rpx(24));
  min-height: 100vh;
  background-color: $color-bg;
}

/* ------------------------------------------------------------------ */
/*  导航行（nav-back-row：返回 26px + 标题 17/600，对齐 17/27/29）        */
/* ------------------------------------------------------------------ */

.navbar {
  @include nav-back-row;
}

/* ------------------------------------------------------------------ */
/*  卡片与行                                                            */
/* ------------------------------------------------------------------ */

/* 常规白卡：card-base 只有 padding+投影，底色/圆角/描边在这里补齐（§5.10：
 * 信息/日志卡 r16 白卡 + 1px #EBE3D4） */
.card {
  @include card-base;
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: $radius-card;
}

.card__title {
  margin-bottom: 8rpx;
  font-size: rpx(15); // 卡内标题 15/600
  font-weight: 600;
}

.card__aside {
  font-size: rpx(12);
}

/* 键值信息行（固件信息 / 更新内容卡：设计稿内部分割线 #F2EDE2）。
 * list-row 自带 32rpx 左右 padding（行贴卡边的场景），卡内与标题对齐须
 * 清零左右；分割线 ::after 同步归零（mixin 默认 32rpx 缩进），同优先级
 * 后者胜出 */
.info-row {
  @include list-row();
  padding-left: 0;
  padding-right: 0;

  &__label,
  &__value {
    font-size: rpx(13.5);
  }

  & + &::after {
    left: 0;
    right: 0;
  }
}

/* ------------------------------------------------------------------ */
/*  顶部主卡（各状态共用骨架，圆底颜色随状态语义切换）                     */
/* ------------------------------------------------------------------ */

/* 顶部主卡（状态卡）：r20 大圆角 + 状态卡轻投影（card-base 已带）
 * padding 严格对齐设计稿屏 1「已是最新」卡（卡 96..310 高 214）：
 *   卡顶 96 → 圆顶 118 = 22px 上内边距
 *   说明文字 baseline 280 → 卡底 310 = 30px 下内边距
 * 原先写的 48rpx / 40rpx 换算成设计px 是 25 / 20.8，**上下都偏**：
 * 上多 3px（整卡内容下移，肉眼可辨的错位）、下少 9px（卡显扁）。2026-12-05 校正 */
.card--hero {
  padding: rpx(22) rpx(32) rpx(23);
  border-radius: $radius-card-lg;
}

.hero {
  &__icon-wrap {
    position: relative;
  }

  &__circle {
    position: relative;
    width: rpx(68); // 64~68px 随状态（绿 68 / 其余 64，差异细微统一 68）
    height: rpx(68);
    border-radius: 50%;
  }

  &__circle--green {
    background-color: $color-primary-soft;
  }

  &__circle--amber {
    background-color: $color-amber-soft;
  }

  &__circle--red {
    background-color: $color-danger-soft;
  }

  &__circle--gray {
    background-color: $color-card-soft;
  }

  &__icon-img {
    width: rpx(38);
    height: rpx(38);

    &--spin {
      animation: fw-spin 0.8s linear infinite;
    }
  }

  // 升级进行态：浅绿圆外圈旋转弧（§5.10 状态 5）
  &__spin-ring {
    position: absolute;
    inset: 0;
    border: rpx(3) solid rgba($color-primary, 0.25);
    border-top-color: $color-primary;
    border-radius: 50%;
    animation: fw-spin 1s linear infinite;
  }

  // 已是最新：图标右下角 22px 绿底白勾徽章
  // 位置严格对齐设计稿（33 页屏 1）：图标圆 cx=195 cy=152 r=34，角标 cx=220 cy=176 r=11
  //   → 角标中心相对圆心 +25/+24，圆心距 34.66 ≈ r，即**角标中心正好落在圆周上**；
  //   换算到 68px 圆容器：left=48px / top=47px，等价 right=-2px / bottom=-1px。
  // ⚠️ 负值必须写成 rpx(-2)，**不能写 -rpx(2)**：Sass 的 `-rpx(4)` 不会被识别成函数调用，
  //    会原样输出非法 CSS `right: -rpx(4)` → 整条声明被浏览器丢弃 → 徽章退回默认位置
  //    （实测压住「v1.0.11」版本号，即本页顶部卡错位；2026-12-05 定位）
  &__badge {
    position: absolute;
    right: rpx(-2);
    bottom: rpx(-1);
    width: rpx(22);
    height: rpx(22);
    background-color: $color-primary;
    border: 1px solid $color-card;
    border-radius: 50%;
  }

  &__badge-img {
    width: rpx(12);
    height: rpx(12);
  }

  // 升级成功：80px 浅绿外晕
  &__halo {
    width: rpx(80);
    height: rpx(80);
    background-color: rgba($color-primary-soft, 0.6);
    border-radius: 50%;
  }

  &__title {
    margin-top: rpx(16); // 圆底→版本号字顶，设计稿屏1：186→202 = 16px
    font-size: rpx(22); // 版本号 22/700
    line-height: 1.3;

    // 升级失败标题（珊瑚红仅失败态图标与标题使用，颜色红线 §5.10）
    &--fail {
      font-size: rpx(19);
      color: $color-danger;
    }
  }

  &__meta {
    margin-top: rpx(17); // 胶囊底→说明文字，设计稿屏1：254→271（字顶）= 17px
    font-size: rpx(12);
    /* 显式 1.3 行高：不写会吃浏览器默认 ~1.4，<text> 行盒底部凭空多出几像素，
     * 使「说明文字→卡底」实测 34px（设计 26px），整卡显高、下方留白不均 */
    line-height: 1.3;

    // 旧固件提示：两行居中
    &--legacy {
      max-width: 100%;
      font-size: rpx(11.5);
      line-height: rpx(18);
    }
  }

  // 原始错误码（failReason 下的小字，排障用）
  &__code {
    margin-top: 4rpx;
    font-size: rpx(10);
  }
}

@keyframes fw-spin {
  to {
    transform: rotate(360deg);
  }
}

/* ------------------------------------------------------------------ */
/*  胶囊 / 进度条 / 三步状态条                                          */
/* ------------------------------------------------------------------ */

.pill {
  margin-top: 16rpx;
  padding: rpx(4) rpx(12);
  background-color: $color-primary-soft;
  border-radius: rpx(9);

  &--amber {
    background-color: $color-amber-soft;
  }

  &--gray {
    background-color: $color-card-soft;
  }

  &__text {
    font-size: rpx(11);
    color: $color-primary-deep;

    &--amber {
      color: $color-amber-ink;
    }

    &--gray {
      color: $color-text-secondary;
    }
  }
}

/* 进度头行：左「下载进度」+ 右深绿百分比（设计稿口径） */
.progress-head {
  align-self: stretch;
  margin-top: 28rpx;

  &__label {
    font-size: rpx(12);
  }

  &__value {
    font-size: rpx(18);
    font-weight: 700;
    color: $color-primary-deep;
  }
}

// 进度条：浅灰轨道 + 主绿填充（高 10px r5；:style 只驱动宽度）
.progress {
  align-self: stretch;
  overflow: hidden;
  height: rpx(10);
  margin-top: 12rpx;
  background-color: $color-input-disabled;
  border-radius: rpx(5);

  &__fill {
    height: 100%;
    background-color: $color-primary;
    border-radius: rpx(5);
    transition: width 300ms ease;
  }
}

/* 局域网直推的字节数/速度小字（真实落盘进度 + 实时速度） */
.progress-hint {
  align-self: stretch;
  margin-top: 10rpx;
  font-size: rpx(12);
  text-align: center;
}

/* 三步状态条（规范 §8：20px 圆点 + 连接线） */
.steps {
  align-self: stretch;
  margin-top: 28rpx;

  &__item {
    flex-shrink: 0;
  }

  &__dot {
    width: rpx(20);
    height: rpx(20);

    &--todo {
      background-color: $color-card-soft;

      .steps__num {
        color: $color-text-muted;
      }
    }

    &--active {
      background-color: $color-primary;

      .steps__num {
        color: $color-white;
      }
    }

    &--done {
      background-color: $color-primary-deep;

      .steps__num {
        color: $color-white;
      }
    }
  }

  &__num {
    font-size: rpx(11);
  }

  // 已完成步圆点内的白色对勾（12px，数字换勾）
  &__check {
    width: rpx(12);
    height: rpx(12);
  }

  &__label {
    margin-top: 8rpx;
    font-size: rpx(11);
  }

  &__line {
    flex: 1;
    min-width: rpx(16);
    height: 1px;
    margin: 0 rpx(6) 20rpx; // 底部对齐圆点圆心（圆点 20 + label 8 + 字高一半）
    background-color: $color-border;

    &--done {
      background-color: $color-primary;
    }
  }
}

/* ------------------------------------------------------------------ */
/*  琥珀提示条（离线 / 不断电，r12 #F7EBD4）                             */
/* ------------------------------------------------------------------ */

.amber-strip {
  gap: 12rpx;
  padding: 20rpx 24rpx;
  border-radius: rpx(12);
  background-color: $color-amber-soft;

  &__icon {
    width: 32rpx;
    height: 32rpx;
    flex-shrink: 0;
  }

  // 不断电提示：琥珀圆底白色感叹号（纯 CSS，画法同 background-guard .status-circle__exclaim）
  &__exclaim {
    gap: rpx(3);
    width: 32rpx;
    height: 32rpx;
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

  &__text {
    font-size: rpx(12.5);
    color: $color-amber-ink;
  }
}

/* ------------------------------------------------------------------ */
/*  绿点日志 / 编号排查建议                                             */
/* ------------------------------------------------------------------ */

.note-item {
  gap: 12rpx;
  padding: 10rpx 0;

  &__dot {
    width: rpx(6);
    height: rpx(6);
    margin-top: rpx(8); // 与首行文字视觉居中
    background-color: $color-primary;
  }

  &__text {
    flex: 1;
    min-width: 0;
    font-size: rpx(13.5);
    line-height: rpx(20);
  }
}

.tip-item {
  gap: 16rpx;
  padding: 12rpx 0;

  &__num {
    width: rpx(20);
    height: rpx(20);
    margin-top: rpx(2);
    background-color: $color-primary-soft;
  }

  &__num-text {
    font-size: rpx(11);
    color: $color-primary-deep;
  }

  &__text {
    flex: 1;
    min-width: 0;
    font-size: rpx(13.5);
    line-height: rpx(20);
  }
}

/* 中性说明卡（升级须知，r16 #EDE6D8） */
.notice {
  padding: 24rpx;
  background-color: $color-card-soft;
  border-radius: rpx(16);

  &__line {
    font-size: rpx(11.5);
    line-height: rpx(20);
    color: $color-text-secondary;

    + .notice__line {
      margin-top: 8rpx;
    }
  }
}

/* ------------------------------------------------------------------ */
/*  底部操作区                                                          */
/* ------------------------------------------------------------------ */

.cta {
  margin-top: auto; // 吸收剩余空间贴底；内容超高时退化为 gap-3 最小间距
  align-self: stretch;

  &__icon {
    width: 32rpx;
    height: 32rpx;
  }

  &__spin {
    @include spinner-ring;
  }

  &__link {
    margin-top: 20rpx;
    font-size: rpx(13);
    color: $color-primary-deep;
  }

  &__hint {
    margin-top: 16rpx;
    font-size: rpx(11);
  }

  // 失败态次按钮与主按钮的间距（AppButton 无纵向 margin，容器补）
  &__secondary {
    margin-top: 16rpx;
  }
}

/* ------------------------------------------------------------------ */
/*  升级确认弹框（基底同 25/32：遮罩 + 白卡 w334 r20 严格垂直居中）        */
/* ------------------------------------------------------------------ */

.mask {
  @include mask-overlay;
}

.confirm {
  @include dialog-card(rpx(334), rpx(24) rpx(20) rpx(20), rpx(20));

  &__title {
    font-size: rpx(18);
    font-weight: 700;
  }

  &__subtitle {
    margin-top: rpx(8);
    font-size: rpx(13);
    text-align: center;
  }

  &__notes {
    align-self: stretch;
    margin-top: rpx(20);
  }

  &__line {
    font-size: rpx(12);
    line-height: rpx(20);

    + .confirm__line {
      margin-top: rpx(6);
    }
  }

  &__strip {
    align-self: stretch;
    margin-top: rpx(14);
    padding: rpx(10) rpx(12);
    background-color: $color-amber-soft;
    border-radius: rpx(10);
  }

  &__strip-text {
    font-size: rpx(11.5);
    line-height: rpx(16);
    color: $color-amber-ink;
    text-align: center;
  }

  &__actions {
    display: flex;
    gap: rpx(10);
    width: 100%;
    margin-top: rpx(24);
  }
}
</style>
