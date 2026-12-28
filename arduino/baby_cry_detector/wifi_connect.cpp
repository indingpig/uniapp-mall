#include "wifi_connect.h"
#include "config.h"
#include "ble_provision.h"
#include <WiFi.h>
#include <Preferences.h>
#include <esp_wifi.h>
#include <esp_wifi_types.h>
#include <esp_heap_caps.h>   // heap_caps_get_largest_free_block (扫描失败诊断: 内部 RAM 最大块)
#include <atomic>

/* ================================================================== */
/*  状态机                                                              */
/*  旧版「单凭据 + 零散 bool」换成显式状态机 (2026-11-30 无感切换):      */
/*   IDLE                 无凭据 (出厂) / 手动配网失败等 BLE 断开回滚    */
/*   BACKOFF_WAIT         退避等待下一轮后台扫描                        */
/*   SCANNING             异步扫描, 命中已存列表建候选队列               */
/*   CONNECTING_AUTO      按候选逐个试连 (含隐藏网槽 0 兜底)            */
/*   CONNECTING_MANUAL    App 经 BLE 写入的新凭据直连                   */
/*   CONNECTED            在线, 监控掉线                                */
/* ================================================================== */

enum WifiState : uint8_t {
  WIFI_IDLE = 0,
  WIFI_BACKOFF_WAIT,
  WIFI_SCANNING,
  WIFI_CONNECTING_AUTO,
  WIFI_CONNECTING_MANUAL,
  WIFI_CONNECTED,
};

struct WifiCred {
  String ssid;
  String pass;
};

/* 同一次扫描命中的已存网络候选 */
struct Candidate {
  uint8_t savedIdx;
  int32_t rssi;
};

/* ================================================================== */
/*  静态状态                                                            */
/* ================================================================== */

static WifiStatusCallback   s_statusCb    = nullptr;
static WifiNoKnownApCallback s_noKnownApCb = nullptr;

static WifiState s_state = WIFI_IDLE;

// 断连原因 (WiFi 事件回调置位, 连接轮询消费): 密码错/认证失败 与 AP 不存在分开,
// 手动配网可就地报「密码错误」而不是傻等 15s 超时
// (3.x 下 4 次握手超时部分 WPA2/WPA3 路由器报 204 而非 15, 两个都归入密码错)
static std::atomic<bool> s_authFail{false};
static std::atomic<bool> s_noApFound{false};

// NVS 多凭据库 (MRU: 槽 0 = 最近成功连接的网)
static Preferences s_prefs;
static WifiCred s_saved[WIFI_MAX_SAVED];
static uint8_t  s_savedCount = 0;
static bool     s_hasSaved = false;      // 出厂态判定 (wifiHasSavedCredentials)

// 当前尝试的凭据 (AUTO = 候选 / MANUAL = App 新凭据 / 隐藏兜底 = 槽 0)
static String s_currentSSID;
static String s_currentPass;

// 候选队列 + 试连位置
static Candidate s_candidates[WIFI_MAX_SAVED];
static uint8_t   s_candCount = 0;
static uint8_t   s_candPos   = 0;
static bool      s_tryingHiddenFallback = false;

// 扫描 / 退避
static uint32_t s_scanStartedAt = 0;      // 本轮扫描发起时刻 (超时兜底)
static uint32_t s_nextRetryAt = 0;        // 下次扫描发起时刻
static uint32_t s_backoff = WIFI_BACKOFF_FIRST_MS;
static uint8_t  s_noKnownScanStreak = 0;  // 连续 0 命中轮数
static bool     s_autoProvNotified = false;  // 本轮断网周期已请求过自动开窗 (只请求一次)

// 连接尝试
static uint32_t s_attemptStart = 0;
static uint32_t s_lastCheck = 0;
static uint8_t  s_manualFailCount = 0;

// 掉线自愈遥测 (LED 慢闪 + App「已尝试 N 次」)
static bool     s_reconnectMode = false;
static uint32_t s_reconnectCount = 0;

/* ================================================================== */
/*  内部工具                                                            */
/* ================================================================== */

/* ================================================================== */
/*  RF 发射功率上限                                                     */
/* ================================================================== */

// 默认 20dBm 时 WiFi TX 峰值电流会拉垮开发板 3.3V 轨 (实测触发 PSRAM/内部 RAM
// 随机位翻转 → lwIP/WiFi 驱动/堆损坏 + WDT 复位); 15dBm 仍在室内可用范围,
// 若供电条件差可继续降到 WIFI_POWER_8_5dBm。
// 注意 arduino-esp32 3.x 中 WiFi.setTxPower() 需在 STA 已启动后才返回成功, 故在
// 所有「STA 启动 / 扫描 / 发起连接 / 连上」入口尽早调用, 而不是等 onConnected()
bool wifiApplyTxPower() {
  // arduino-esp32 3.x 的 WiFi.setTxPower() 先检查 WiFi.STA.started() (由 STAClass
  // 自身的 STA_START 回调异步置位): 在本函数的 STA_START 回调内或 WiFi.mode(WIFI_STA)
  // 刚返回时该标志可能尚未置位, 会被误拒。故返回 false 时直接回落底层 esp_wifi API
  // (不依赖 started 标志), 以 err == ESP_OK 判定成功
  if (WiFi.setTxPower(WIFI_POWER_15dBm)) return true;
  esp_err_t err = esp_wifi_set_max_tx_power((int8_t)WIFI_POWER_15dBm);
  if (err == ESP_OK) return true;
  Serial.printf("[WiFi] ⚠️ setTxPower(15dBm) 失败: %s (STA 未启动或驱动拒绝), 发射功率仍可能为默认 20dBm\n",
                esp_err_to_name(err));
  return false;
}

static void reportStatus(const char* status) {
  if (s_statusCb) {
    s_statusCb(status);
  }
}

static uint32_t nextBackoff(uint32_t cur) {
  if (cur < WIFI_BACKOFF_STEP2_MS) return WIFI_BACKOFF_STEP2_MS;
  return WIFI_BACKOFF_MAX_MS;
}

// 发起一次连接尝试 (候选/隐藏兜底/手动配网共用)
static void startAttempt(uint32_t now) {
  WiFi.disconnect(false);
  WiFi.begin(s_currentSSID.c_str(), s_currentPass.c_str());
  // WiFi.begin 后 STA 已启动: 立刻限功率, 覆盖认证/关联/四次握手/DHCP 全程
  // (不能等 onConnected 才设, 握手期 20dBm 已可能把 3.3V 轨拉垮)
  wifiApplyTxPower();
  // 关 WiFi 省电: modem 在 beacon 间隔打盹会让 TCP ACK 迟滞 100-400ms,
  // 超过 wsRing (250ms) 即采集推流丢样 (2026-11-24 lost=yes 定位)
  WiFi.setSleep(false);
  if (s_reconnectMode) s_reconnectCount++;
  s_attemptStart = now;
  s_lastCheck = 0;
  s_authFail = false;
  s_noApFound = false;
}

/* ---------- NVS 凭据库 ---------- */

// 全量落盘: 数量 + 各槽位 + 旧单键同步为槽 0 (旧固件回滚后仍能联网)
// 调用点仅在「连上后置顶/新增」与「旧键迁移」, 写入频率 = 换网频率, 无磨损压力
static void persistCredentials() {
  s_prefs.putUChar(NVS_KEY_WIFI_COUNT, s_savedCount);
  for (uint8_t i = 0; i < s_savedCount; i++) {
    char key[8];
    snprintf(key, sizeof(key), "w_s%u", i);
    s_prefs.putString(key, s_saved[i].ssid);
    snprintf(key, sizeof(key), "w_p%u", i);
    s_prefs.putString(key, s_saved[i].pass);
  }
  if (s_savedCount > 0) {
    s_prefs.putString(NVS_KEY_WIFI_SSID, s_saved[0].ssid);
    s_prefs.putString(NVS_KEY_WIFI_PASS, s_saved[0].pass);
  }
}

static void loadSavedCredentials() {
  uint8_t cnt = s_prefs.getUChar(NVS_KEY_WIFI_COUNT, 0);
  if (cnt > WIFI_MAX_SAVED) cnt = WIFI_MAX_SAVED;
  for (uint8_t i = 0; i < cnt && s_savedCount < WIFI_MAX_SAVED; i++) {
    char key[8];
    snprintf(key, sizeof(key), "w_s%u", i);
    String ssid = s_prefs.getString(key, "");
    snprintf(key, sizeof(key), "w_p%u", i);
    String pass = s_prefs.getString(key, "");
    if (ssid.length() > 0 && pass.length() > 0) {
      s_saved[s_savedCount].ssid = ssid;
      s_saved[s_savedCount].pass = pass;
      s_savedCount++;
    }
  }
  // 旧单键固件升级首启: 平滑迁移进槽 0
  if (s_savedCount == 0) {
    String ssid = s_prefs.getString(NVS_KEY_WIFI_SSID, "");
    String pass = s_prefs.getString(NVS_KEY_WIFI_PASS, "");
    if (ssid.length() > 0 && pass.length() > 0) {
      s_saved[0].ssid = ssid;
      s_saved[0].pass = pass;
      s_savedCount = 1;
      persistCredentials();
      Serial.println("[WiFi] 旧单凭据已迁移到多凭据库槽位 0");
    }
  }
  s_hasSaved = s_savedCount > 0;
}

// MRU 置顶落盘 (仅在 WL_CONNECTED 时调用): 连上哪个网哪个进槽 0。
// 槽 0 且密码未变 = 零擦写 (7x24 同网重连无 NVS 磨损)
static void saveCredentialMRU(const String& ssid, const String& pass) {
  if (s_savedCount > 0 && s_saved[0].ssid == ssid && s_saved[0].pass == pass) return;

  int idx = -1;
  for (uint8_t i = 0; i < s_savedCount; i++) {
    if (s_saved[i].ssid == ssid) { idx = i; break; }
  }
  if (idx == 0) {
    s_saved[0].pass = pass;   // 同网改密
  }
  else if (idx > 0) {
    for (int i = idx; i > 0; i--) s_saved[i] = s_saved[i - 1];
    s_saved[0] = {ssid, pass};
  }
  else {
    if (s_savedCount < WIFI_MAX_SAVED) s_savedCount++;
    for (int i = s_savedCount - 1; i > 0; i--) s_saved[i] = s_saved[i - 1];
    s_saved[0] = {ssid, pass};
  }
  persistCredentials();
  Serial.printf("[WiFi] 凭据库更新: %u 组, 置顶 [%s]\n", s_savedCount, ssid.c_str());
}

/* ---------- 扫描 ---------- */

void wifiConnectAbortScan() {
  // 底层扫描状态机全局唯一: 停掉并清结果, 避免后续 scanNetworks 撞
  // ESP_ERR_WIFI_STATE / scanComplete 读到陈旧数据。无扫描在跑时均无害
  esp_wifi_scan_stop();
  WiFi.scanDelete();
  if (s_state == WIFI_SCANNING) {
    s_state = WIFI_BACKOFF_WAIT;
    s_nextRetryAt = millis() + 2000;
  }
}

bool wifiIsScanning() {
  return s_state == WIFI_SCANNING;
}

// 发起后台异步扫描 (BACKOFF_WAIT → SCANNING); 失败留在 BACKOFF_WAIT 稍后重试
static void startBackgroundScan(uint32_t now) {
  WiFi.mode(WIFI_STA);
  // mode() 启动 STA 后立刻限功率, 覆盖后台扫描阶段
  wifiApplyTxPower();
  WiFi.disconnect(false);
  int16_t res = WiFi.scanNetworks(/* async */ true);
  if (res == WIFI_SCAN_FAILED) {
    // 自愈 (2026-11-30 真机实证): EI 竞技场运行 + BLE 栈常驻时内部 RAM 紧张,
    // esp_wifi 扫描缓冲分配失败 → WIFI_SCAN_FAILED; 底层残留扫描态/标志不清
    // 的话会永久失败, 每次重试前先彻底清一遍 (esp_wifi_scan_stop + scanDelete)
    esp_wifi_scan_stop();
    WiFi.scanDelete();
    Serial.printf("[WiFi] 扫描发起失败 3s 后重试 (sta=%d 内部RAM最大块=%u)\n",
                  WiFi.status(),
                  (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    s_nextRetryAt = now + 3000;
    return;
  }
  s_scanStartedAt = now;
  s_state = WIFI_SCANNING;
  Serial.println("[WiFi] 后台扫描周边 WiFi...");
}

// 对候选队列第 pos 个已存网络发起连接 (AUTO 态)
static void beginCandidate(uint8_t pos, uint32_t now) {
  const WifiCred& c = s_saved[s_candidates[pos].savedIdx];
  s_currentSSID = c.ssid;
  s_currentPass = c.pass;
  Serial.printf("[WiFi] 尝试已存网络 %u/%u: %s (rssi %ld)\n",
                (unsigned)(pos + 1), (unsigned)s_candCount,
                c.ssid.c_str(), (long)s_candidates[pos].rssi);
  reportStatus(BLE_STATUS_CONNECTING_WIFI);
  startAttempt(now);
}

// 扫描结果分派: 候选 > 0 → 逐个试连; 0 命中 → 重扫 / 隐藏兜底 / 巡检
// (candCount 为本次扫描建好的 s_candidates 填充数; 调用前 state 仍是 SCANNING)
static void handleScanResult(uint8_t candCount, uint32_t now) {
  s_state = WIFI_BACKOFF_WAIT;   // 缺省落回退避态, 候选分支在下面覆盖
  if (candCount > 0) {
    s_candCount = candCount;
    s_candPos = 0;
    s_tryingHiddenFallback = false;
    beginCandidate(0, now);
    s_state = WIFI_CONNECTING_AUTO;
    return;
  }

  s_noKnownScanStreak++;
  if (s_noKnownScanStreak < WIFI_NO_AP_STREAK_TO_OPEN_BLE) {
    // 第 1 轮 0 命中: 防单次扫描丢包, 短隔再扫一轮
    Serial.printf("[WiFi] 第 %u 轮扫描无已知网, %us 后再扫\n",
                  (unsigned)s_noKnownScanStreak, WIFI_SCAN_RETRY_GAP_MS / 1000);
    s_nextRetryAt = now + WIFI_SCAN_RETRY_GAP_MS;
    return;
  }
  if (!s_autoProvNotified) {
    // 连续 0 命中: 对槽 0 做一次隐藏 SSID 兜底直连 (扫描看不到隐藏网)。
    // 用 >= 而非 == : BLE 会话守门可能让本轮开窗请求被跳过, 断开后下一轮
    // 0 命中要能重新走到兜底+开窗, 不能卡死在巡检分支
    Serial.println("[WiFi] 连续 0 命中, 对槽位 0 做隐藏网兜底直连 (10s)");
    s_tryingHiddenFallback = true;
    s_candCount = 0;
    s_currentSSID = s_saved[0].ssid;
    s_currentPass = s_saved[0].pass;
    reportStatus(BLE_STATUS_CONNECTING_WIFI);
    startAttempt(now);
    s_state = WIFI_CONNECTING_AUTO;
    return;
  }
  // 自动窗已开过: 低频巡检 (原网恢复 / 换了新环境配好网都会走成功分支复位)
  s_backoff = nextBackoff(s_backoff);
  Serial.printf("[WiFi] 巡检: %lus 后再扫\n", (unsigned long)(s_backoff / 1000));
  s_nextRetryAt = now + s_backoff;
}

// 一个候选 (或隐藏兜底) 连接失败: 换下一个候选, 或收轮进退避 + 请求自动开窗
static void candidateFailed(uint32_t now) {
  if (!s_tryingHiddenFallback && (uint8_t)(s_candPos + 1) < s_candCount) {
    s_candPos++;
    beginCandidate(s_candPos, now);
    return;
  }

  // 本轮所有在场候选均失败 (路由器改密 / 全都不在场 + 隐藏兜底失败)
  Serial.println("[WiFi] 本轮候选全部失败");
  WiFi.disconnect(false);
  // 请求自动开窗 (只一次): BLE 会话中不开 (用户正在操作, 开窗会切换模式
  // 重置会话鉴权态 —— onWifiNoKnownAp 侧还有第二道守门)
  if (!s_autoProvNotified && !bleProvisionIsConnected() &&
      (s_tryingHiddenFallback || s_noKnownScanStreak >= WIFI_NO_AP_STREAK_TO_OPEN_BLE || s_candCount > 0)) {
    s_autoProvNotified = true;
    if (s_noKnownApCb) {
      Serial.println("[WiFi] 已存网络不可用, 请求开启受信任配网窗");
      s_noKnownApCb();
    }
  }
  s_reconnectMode = true;
  s_backoff = nextBackoff(s_backoff);
  s_nextRetryAt = now + s_backoff;
  s_state = WIFI_BACKOFF_WAIT;
}

// 连接成功 (AUTO / MANUAL 共用): MRU 落盘 + 全部计数复位
static void onConnected(uint32_t now) {
  (void)now;
  // 连上后再确认一次限功率 (STA_START 事件与 startAttempt 已设过, 这里幂等兜底)
  wifiApplyTxPower();
  Serial.printf("[WiFi] Connected! IP: %s SSID: [%s] RSSI: %d\n",
                WiFi.localIP().toString().c_str(),
                WiFi.SSID().c_str(), WiFi.RSSI());
  if (s_reconnectMode) {
    Serial.printf("[WiFi] 掉线重连成功 (尝试 %lu 次)\n", (unsigned long)s_reconnectCount);
  }
  saveCredentialMRU(s_currentSSID, s_currentPass);
  s_hasSaved = true;
  s_reconnectMode = false;
  s_noKnownScanStreak = 0;
  s_autoProvNotified = false;
  s_manualFailCount = 0;
  s_backoff = WIFI_BACKOFF_FIRST_MS;   // 成功清零: 下一轮掉线从 3s 起步
  reportStatus(BLE_STATUS_WIFI_CONNECTED);
  s_state = WIFI_CONNECTED;
}

/* ================================================================== */
/*  对外接口                                                            */
/* ================================================================== */

void wifiConnectInit(WifiStatusCallback statusCb, WifiNoKnownApCallback noKnownApCb) {
  s_statusCb = statusCb;
  s_noKnownApCb = noKnownApCb;
  s_prefs.begin(NVS_NAMESPACE, false);

  // 关闭库级自动重连 (2026-11-30 真机定位, 必须最优先): arduino-esp32 3.x 默认
  // _autoReconnect=true 且把 NO_AP_FOUND 列为可重连原因 —— WiFi.begin 找不到
  // AP 时库自己无限 disconnect+connect, 射频恒处 connecting 态, esp_wifi_scan_start
  // 恒 ESP_ERR_WIFI_STATE → 巡逻扫描与 BLE 列表扫描全部永久失败。重连完全归
  // 本状态机管 (候选轮换/退避/自动开窗都依赖扫描能起来), 库不得插手
  WiFi.setAutoReconnect(false);

  // STA 启动第一时间限功率: 任何 WiFi.mode(WIFI_STA)/WiFi.begin 启动 STA 都会
  // 触发 STA_START 事件, 覆盖扫描、认证、关联、握手全程 (不等 onConnected)
  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    (void)event;
    (void)info;
    wifiApplyTxPower();
  }, WiFiEvent_t::ARDUINO_EVENT_WIFI_STA_START);

  // 断连原因监听: 认证类失败要尽早告知 App (配对等待只有 30s);
  // NO_AP_FOUND 让自动选网立即换下一候选, 不傻等超时
  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    uint8_t reason = info.wifi_sta_disconnected.reason;
    if (reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT ||
        reason == WIFI_REASON_AUTH_FAIL ||
        reason == WIFI_REASON_HANDSHAKE_TIMEOUT) {
      s_authFail.store(true, std::memory_order_release);
    }
    else if (reason == WIFI_REASON_NO_AP_FOUND) {
      s_noApFound.store(true, std::memory_order_release);
    }
  }, WiFiEvent_t::ARDUINO_EVENT_WIFI_STA_DISCONNECTED);

  loadSavedCredentials();
  if (s_hasSaved) {
    Serial.printf("[WiFi] 凭据库 %u 组, 槽 0 = [%s]\n", s_savedCount, s_saved[0].ssid.c_str());
    s_nextRetryAt = millis() + 500;   // 稍缓首轮扫描: 等 BLE/系统初始化完
    s_state = WIFI_BACKOFF_WAIT;
  }
  else {
    Serial.println("[WiFi] 无已存凭据, 等待 BLE 配网");
    s_state = WIFI_IDLE;
  }
}

void wifiConnectBegin(const String& ssid, const String& pass) {
  Serial.printf("[WiFi] App 新凭据, 直连 [%s]...\n", ssid.c_str());
  // 清后台扫描残留 (两个模块共用全局扫描状态机, 撞上会 ESP_ERR_WIFI_STATE)
  wifiConnectAbortScan();
  s_currentSSID = ssid;
  s_currentPass = pass;
  s_manualFailCount = 0;
  s_candCount = 0;
  s_tryingHiddenFallback = false;
  s_reconnectMode = false;
  s_noKnownScanStreak = 0;
  s_backoff = WIFI_BACKOFF_FIRST_MS;
  reportStatus(BLE_STATUS_CONNECTING_WIFI);
  startAttempt(millis());
  s_state = WIFI_CONNECTING_MANUAL;
}

void wifiReconnectSaved() {
  if (s_savedCount == 0 || wifiIsConnected()) return;
  if (s_state == WIFI_SCANNING || s_state == WIFI_CONNECTING_AUTO || s_state == WIFI_CONNECTING_MANUAL) return;

  if (bleProvisionIsConnected()) {
    // 「仅改服务器」就发生在 BLE 会话中: BACKOFF_WAIT 会被扫描互斥挡住,
    // 直接对槽 0 直连。失败不会触发自动开窗 (candidateFailed 有会话守门 +
    // 固件 onWifiNoKnownAp 第二道守门), 只按退避巡检
    s_currentSSID = s_saved[0].ssid;
    s_currentPass = s_saved[0].pass;
    s_tryingHiddenFallback = false;
    s_candCount = 0;
    Serial.printf("[WiFi] BLE 会话中立即重连已存 [%s]\n", s_currentSSID.c_str());
    reportStatus(BLE_STATUS_CONNECTING_WIFI);
    startAttempt(millis());
    s_state = WIFI_CONNECTING_AUTO;
  }
  else {
    // 平时 (可能在退避等待): 提前发起下一轮扫描
    s_backoff = WIFI_BACKOFF_FIRST_MS;
    s_nextRetryAt = millis();
    s_state = WIFI_BACKOFF_WAIT;
  }
}

void wifiLoop() {
  uint32_t now = millis();

  switch (s_state) {

  case WIFI_IDLE:
    // 手动配网失败后原地等用户 (BLE 会话还在, App 可能重试);
    // 用户离开 (BLE 断) 且有已存凭据 → 回滚扫描旧网, 不让设备变砖
    if (s_hasSaved && !bleProvisionIsConnected()) {
      s_reconnectMode = true;
      s_backoff = WIFI_BACKOFF_FIRST_MS;
      s_nextRetryAt = now + 1000;
      s_state = WIFI_BACKOFF_WAIT;
      Serial.println("[WiFi] BLE 已断开, 回滚扫描已存网络");
    }
    break;

  case WIFI_BACKOFF_WAIT:
    if ((int32_t)(now - s_nextRetryAt) >= 0) {
      // BLE 互斥: 会话或列表扫描进行中不抢射频 (推流/配网优先), 顺延
      if (bleProvisionIsConnected() || bleProvisionIsScanning()) {
        s_nextRetryAt = now + 2000;
        break;
      }
      startBackgroundScan(now);   // 失败时留在本态并已排定重试
    }
    break;

  case WIFI_SCANNING: {
    int16_t n = WiFi.scanComplete();
    if (n == WIFI_SCAN_RUNNING) {
      // 扫描卡死兜底 (射频被强占/驱动异常): 10s 未回当 0 命中收轮。
      // 先底层中止再删结果 —— scanDelete 只释放结果内存, 不停底层扫描,
      // 不 scan_stop 会让僵尸扫描一直占着射频 (2026-11-30 复审补)
      if ((uint32_t)(now - s_scanStartedAt) > 10000) {
        Serial.println("[WiFi] 扫描超时, 当作 0 命中");
        esp_wifi_scan_stop();
        WiFi.scanDelete();
        handleScanResult(0, now);
      }
      break;
    }
    if (n < 0) {
      Serial.printf("[WiFi] 扫描失败 (%d), 当作 0 命中\n", n);
      WiFi.scanDelete();
      handleScanResult(0, now);
      break;
    }

    // 建候选队列: 扫描结果 × 已存列表 SSID 精确匹配, 同槽保留最强 RSSI。
    // 外层不设 candCount 截断: 候选满后同名更强 AP 仍要参与同槽 RSSI 合并,
    // 只在「追加新候选」时判满 (2026-11-30 复审修正)
    uint8_t candCount = 0;
    for (int16_t i = 0; i < n; i++) {
      String ssid = WiFi.SSID(i);
      if (ssid.length() == 0) continue;   // 隐藏网扫描看不到, 由兜底直连覆盖
      for (uint8_t j = 0; j < s_savedCount; j++) {
        if (ssid != s_saved[j].ssid) continue;
        int32_t rssi = WiFi.RSSI(i);
        uint8_t k = 0;
        for (; k < candCount; k++) {
          if (s_candidates[k].savedIdx == j) {
            if (rssi > s_candidates[k].rssi) s_candidates[k].rssi = rssi;
            break;
          }
        }
        if (k == candCount && candCount < WIFI_MAX_SAVED) {
          s_candidates[candCount].savedIdx = j;
          s_candidates[candCount].rssi = rssi;
          candCount++;
        }
        break;
      }
    }
    WiFi.scanDelete();

    // 排序: RSSI 降序 (n≤5 冒泡足够); 槽 0 (最近成功网) 且 rssi >= -75 置顶
    // 粘滞 —— 多热点信号接近时不无谓跳网
    for (uint8_t a = 0; a + 1 < candCount; a++) {
      for (uint8_t b = 0; b + 1 + a < candCount; b++) {
        if (s_candidates[b].rssi < s_candidates[b + 1].rssi) {
          Candidate tmp = s_candidates[b];
          s_candidates[b] = s_candidates[b + 1];
          s_candidates[b + 1] = tmp;
        }
      }
    }
    if (candCount > 1 && s_candidates[0].savedIdx != 0) {
      for (uint8_t k = 1; k < candCount; k++) {
        if (s_candidates[k].savedIdx == 0 && s_candidates[k].rssi >= -75) {
          Candidate top = s_candidates[k];
          for (uint8_t m = k; m > 0; m--) s_candidates[m] = s_candidates[m - 1];
          s_candidates[0] = top;
          Serial.println("[WiFi] 槽 0 信号尚可, 粘滞置顶");
          break;
        }
      }
    }

    Serial.printf("[WiFi] 扫描完成: %d AP, 命中 %u 个已存网\n", n, candCount);
    handleScanResult(candCount, now);
    break;
  }

  case WIFI_CONNECTING_AUTO:
    if (now - s_lastCheck < WIFI_SCAN_POLL_INTERVAL_MS) return;
    s_lastCheck = now;

    if (WiFi.status() == WL_CONNECTED) {
      onConnected(now);
      break;
    }
    {
      bool authFail = s_authFail.exchange(false);
      bool noAp = s_noApFound.exchange(false);
      uint32_t timeout = s_tryingHiddenFallback ? WIFI_HIDDEN_FALLBACK_TIMEOUT_MS
                                                : WIFI_AUTO_ATTEMPT_TIMEOUT_MS;
      if (authFail || noAp || (uint32_t)(now - s_attemptStart) > timeout) {
        if (authFail) Serial.println("[WiFi] 候选认证失败 (密码错/被拒)");
        if (noAp) Serial.println("[WiFi] 候选不在场 (NO_AP_FOUND)");
        candidateFailed(now);
      }
    }
    break;

  case WIFI_CONNECTING_MANUAL:
    if (now - s_lastCheck < WIFI_SCAN_POLL_INTERVAL_MS) return;
    s_lastCheck = now;

    if (WiFi.status() == WL_CONNECTED) {
      onConnected(now);
      break;
    }
    if (s_authFail.exchange(false)) {
      // 密码错立即收场: 不覆盖 NVS, App 就地行内提示
      Serial.println("[WiFi] 密码错误 (4-Way Handshake Timeout)");
      WiFi.disconnect(false);
      reportStatus(BLE_STATUS_ERROR_WIFI_PASS);
      s_state = WIFI_IDLE;   // BLE 断开后由 IDLE 回滚旧网
      break;
    }
    if (s_noApFound.exchange(false) || (uint32_t)(now - s_attemptStart) > WIFI_MANUAL_ATTEMPT_TIMEOUT_MS) {
      s_manualFailCount++;
      if (s_manualFailCount < WIFI_MANUAL_MAX_ATTEMPTS) {
        Serial.printf("[WiFi] 手动配网尝试 #%u 失败, 重试\n", (unsigned)s_manualFailCount);
        startAttempt(now);
      }
      else {
        // 达上限: 报错收尾, 不覆盖 NVS; BLE 断开后 IDLE 自动回滚连回旧网
        Serial.println("[WiFi] 手动配网放弃 (凭据未落盘, 断开 BLE 后回滚旧网)");
        WiFi.disconnect(false);
        reportStatus(BLE_STATUS_ERROR_WIFI);
        s_state = WIFI_IDLE;
      }
    }
    break;

  case WIFI_CONNECTED:
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("[WiFi] 掉线 (曾连上), 进入退避重连");
      s_reconnectMode = true;
      s_reconnectCount = 0;
      s_noKnownScanStreak = 0;
      s_autoProvNotified = false;
      s_backoff = WIFI_BACKOFF_FIRST_MS;
      s_nextRetryAt = now + WIFI_BACKOFF_FIRST_MS;
      s_state = WIFI_BACKOFF_WAIT;
    }
    break;
  }
}

bool wifiIsConnected() {
  return WiFi.status() == WL_CONNECTED;
}

bool wifiHasSavedCredentials() {
  return s_hasSaved;
}

String wifiGetIP() {
  return WiFi.localIP().toString();
}

String wifiGetCurrentSSID() {
  return wifiIsConnected() ? WiFi.SSID() : String("");
}

int32_t wifiGetRSSI() {
  return wifiIsConnected() ? (int32_t)WiFi.RSSI() : 0;
}

bool wifiIsReconnecting() {
  return s_reconnectMode;
}

uint32_t wifiGetReconnectCount() {
  return s_reconnectCount;
}
