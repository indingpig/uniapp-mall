# Wi-Fi 无感切换与免重置换网 — 端到端整合实施方案

> **定位**：本文档是可直接交给代码执行模型（如 GLM 5.3 Flash）按步骤落地的施工图纸。所有文件路径、数据结构、接口契约、并发边界和项目硬约束均基于当前仓库源码核对，请严格按步骤实现，**不要自行发明新协议或删改无关逻辑**。

---

## 1. 目标与最终体验

彻底解决“每次换 Wi-Fi 都要重置板子重配”的痛点，覆盖三类高频场景：

| 场景 | 优化后体验 |
|------|-----------|
| **场景 A：固定环境来回切**（家 / 父母家 / 公司 / 手机热点） | NVS 记忆最近 **5 组** Wi-Fi（MRU 排序）。开机或掉线时先异步扫描周边 1~2 秒，命中已存列表按信号择优直连，**上电 3~5 秒无感自连，零操作**。 |
| **场景 B：带去全新 Wi-Fi 环境**（酒店 / 亲戚家，不想抠板子按 BOOT） | 连续 2 轮扫描未命中任何已存 Wi-Fi（且隐藏网兜底失败，共 ~15~20s）→ 自动开启 **5 分钟受信任 BLE 配网窗（`BLE_PROV_AUTO`）**。持有本机 `DEVICE_TOKEN` 的主人 App 可直接连蓝牙换网，陌生手机无法篡改；后台持续低频巡检，原网恢复即自动连回并关窗。 |
| **场景 C：设备在线时提前换网**（换路由器 / 切热点） | App「设备详情」页展示真实当前 Wi-Fi/IP/信号，所有者点击「更换 Wi-Fi」→ 后端 WS 下发 `open_provision` 指令 → 板子立即开 5 分钟受信任 BLE 窗（`BLE_PROV_AUTO`，自动校验本地 `DEVICE_TOKEN`，防陌生人劫持）→ App 自动跳入「更换 Wi-Fi」专属模式并开始扫描。**换网输错密码不覆写 NVS，BLE 断开后自动回滚连回旧网（防变砖）**。 |

---

## 2. 全局硬约束（执行前必读，严禁违反）

1. **不动 BLE GATT 特征值表**：不增删任何 BLE 特征值，保持 `BLE_SERVICE_NUM_HANDLES = 24` 与 `BLE_GATT_TABLE_VERSION = 2` 不变（避免触发 Android/EMUI GATT 缓存失效与全员重配对）。
2. **不新增固件 `.cpp/.h` 源文件**：所有固件改动收敛在现有 5 个文件中（`config.h`、`wifi_connect.h/.cpp`、`ble_provision.h/.cpp`、`server_link.cpp`、`baby_cry_detector.ino`），无需改 `platformio.ini` 的 `build_src_filter`。
3. **固件线程与内存安全**：
   - BLE 写回调运行在 BT 任务，**绝不能在 BT 回调里直接调 WiFi / ServerLink API**；跨核共享标志一律用 `std::atomic<bool>`。
   - 所有超时判断必须用无符号减法或有符号差值 `(int32_t)(now - deadline) >= 0`（防 49.7 天 `millis()` 回绕）。
   - `arduino-esp32` 3.x：`BLECharacteristic::getValue()` 返回 `String`；WiFi 连接后必须调用 `WiFi.setSleep(false)`。
   - **禁止**在 `setup()` 或 `wifi_connected` 直接调用 `startListening()`（推理启停时机保持现状）。
4. **安全与脱敏红线（AGENTS.md 强制）**：
   - 严禁在代码、注释、日志、测试中写入真实 Wi-Fi SSID、密码、IP、服务器地址或 `DEVICE_TOKEN`。
   - 固件串口日志**绝不打印明文 Wi-Fi 密码或 `DEVICE_TOKEN` 本体**（最多打长度）。
5. **uni-app 规范**：
   - 禁止 `window`/`document`/`localStorage`/`fetch`，一律使用 `uni.*` 与 `@/utils/request`。
   - 禁止手改生成文件：`src/pages.json`、`src/manifest.json`、`components.d.ts`、`src/utils/icons.ts`。
   - 颜色用 `$color-*` / `colors.*`（禁硬编码 hex）；按钮用 `<AppButton>`；**禁止在 flex 子元素上加垂直 margin 原子类**；ESLint 强制分号（`semi: true`）。
6. **Server 规范**：
   - ESM 模块（相对导入必须带 `.js` 后缀）。
   - 路由响应只允许 `ok(res, data)` 或 `throw new ApiError(status, message, code)`（见 `server/src/services/errors.js`）。

---

## 3. 总体架构与时序

```mermaid
flowchart TD
    Boot["ESP32 上电 / 掉线"] --> HasCred{"NVS 有已存 Wi-Fi?"}
    HasCred -- 否 --> Factory["出厂态: BLE_PROV_OPEN (5min)"]
    HasCred -- 是 --> BleBusy{"BLE 已连接或正在扫列表?"}
    BleBusy -- 是 --> WaitBle["暂缓后台扫描 (WIFI_BACKOFF_WAIT)"]
    BleBusy -- 否 --> Scan["异步 WiFi.scanNetworks(true)"]
    Scan --> Match{"命中 NVS 列表 (最多 5 组)?"}
    Match -- 是 --> TryAuto["按信号降序逐个试连 (12s/个)"]
    TryAuto -- 成功 --> Online["已联网: 置顶落盘 NVS + 关自动窗 + 上报 deviceInfo"]
    TryAuto -- 全部失败 --> Streak["失败轮次 +1"]
    Match -- 否 --> Streak
    Streak -- 第1轮 --> Retry5s["等 5s 再扫 1 轮"]
    Streak -- 第2轮 --> Hidden["对槽位 0 做 1 次 10s 隐藏网兜底直连"]
    Hidden -- 成功 --> Online
    Hidden -- 失败 --> AutoWin["自动开启 BLE_PROV_AUTO (5min, 需验 DEVICE_TOKEN) + 30~60s 低频后台巡检"]
```

---

## 4. 分端详细实施规格

### Phase 1：ESP32 固件改造（核心）

#### 4.1 [config.h](arduino/baby_cry_detector/config.h)

1. **新增多 Wi-Fi NVS 键与上限常量**（保留旧 `NVS_KEY_WIFI_SSID` / `NVS_KEY_WIFI_PASS` 用于迁移与回退兼容）：
   ```cpp
   #define WIFI_MAX_SAVED              5          // NVS 最多记忆 5 组 Wi-Fi (MRU)
   #define NVS_KEY_WIFI_COUNT          "wifi_cnt" // uint8: 已存条数 (0..5)
   // 槽位键动态拼接: "w_s0".."w_s4" (SSID), "w_p0".."w_p4" (Pass)
   ```
2. **新增智能选网与防变砖超时参数**（保留旧常量不删以免子引用异常，新增清晰命名）：
   ```cpp
   #define WIFI_AUTO_ATTEMPT_TIMEOUT_MS    12000  // 自动选网单热点连接上限 (12s)
   #define WIFI_HIDDEN_FALLBACK_TIMEOUT_MS 10000  // 隐藏 SSID 槽位 0 兜底直连上限 (10s)
   #define WIFI_MANUAL_ATTEMPT_TIMEOUT_MS  15000  // BLE 手动配网单次上限 (15s)
   #define WIFI_MANUAL_MAX_ATTEMPTS        2      // BLE 手动配网最多 2 次 (30s 内收口)
   #define WIFI_SCAN_RETRY_GAP_MS          5000   // 0 命中时第 1→2 轮扫描间隔 (5s)
   #define WIFI_NO_AP_STREAK_TO_OPEN_BLE   2      // 连续 2 轮无已知 AP 后触发自动配网窗
   #define WIFI_SCAN_POLL_INTERVAL_MS      500    // 扫描态与连接态检查间隔 (比原 3s 更灵敏)
   ```
3. **新增 BLE 状态错误码**（复用现有 Status 特征值，不动 GATT 表）：
   ```cpp
   #define BLE_STATUS_ERROR_AUTH_REQUIRED  "error:auth_required" // 自动窗模式缺少/不匹配 DEVICE_TOKEN
   ```

---

#### 4.2 [ble_provision.h](arduino/baby_cry_detector/ble_provision.h) & [ble_provision.cpp](arduino/baby_cry_detector/ble_provision.cpp)

1. **三态配网窗枚举与接口**（在 `ble_provision.h`）：
   ```cpp
   enum BleProvisionMode : uint8_t {
     BLE_PROV_CLOSED = 0, // 停广播，拒写
     BLE_PROV_AUTO   = 1, // 受信任窗（失联自动 / 远程 open_provision）：开广播，允许扫列表；提交须校验 NVS 已存 DEVICE_TOKEN
     BLE_PROV_OPEN   = 2, // 全开放窗（仅物理在场：出厂态 / BOOT 3s）：允许新机配网与写入/轮换新令牌
   };

   void bleProvisionSetMode(BleProvisionMode mode);
   BleProvisionMode bleProvisionGetMode();
   // 保留旧签名兼容 collect_server.cpp：true → BLE_PROV_OPEN，false → BLE_PROV_CLOSED
   void bleProvisionSetEnabled(bool enabled);
   bool bleProvisionIsEnabled();
   bool bleProvisionIsScanning(); // 返回 s_scanRequested.load()，供 wifi_connect 防扫描并发冲突
   ```

2. **状态变量调整**（在 `ble_provision.cpp`）：
   - 将原 `static std::atomic<bool> s_enabled{true};` 替换为：
     ```cpp
     static std::atomic<uint8_t> s_provMode{(uint8_t)BLE_PROV_OPEN};
     static std::atomic<bool>    s_sessionTokenVerified{false};
     ```
   - `bleProvisionSetMode(mode)`：
     - 若新旧模式相同直接 return。
     - 更新 `s_provMode.store((uint8_t)mode)`；每次切换模式顺便重置 `s_sessionTokenVerified = false`。
     - `mode == BLE_PROV_CLOSED` → `BLEDevice::stopAdvertising()`；否则 → `BLEDevice::startAdvertising()`（若当前未处于已连接状态，或统一调用 `startAdvertising()` 保持与原实现一致）。
     - 打印清晰日志，区分 `OPEN` / `AUTO` / `CLOSED`。
   - `ServerConnectionCallback::onConnect` 和 `onDisconnect`：
     - 两处均重置 `s_sessionTokenVerified = false`。
     - `onDisconnect` 中判断 `bleProvisionIsEnabled()` 决定是否恢复广播。
   - **工具函数：定长比对**（避免时序侧信道）：
     ```cpp
     static bool constantTimeEquals(const String& a, const String& b) {
       if (a.length() != b.length()) return false;
       uint8_t diff = 0;
       for (size_t i = 0; i < a.length(); i++) {
         diff |= (uint8_t)(a[i] ^ b[i]);
       }
       return diff == 0;
     }
     ```

3. **写入回调鉴权守门**（零漏洞，不破坏既有加密时序）：
   - `writeAllowed(const char* what)`：仅检查 `bleProvisionIsEnabled()`（`CLOSED` 时拒写报 `BLE_STATUS_ERROR_PROVISION`）。
   - `WifiListWriteCallback::onWrite`：**保持现有逻辑完全不变**（它负责触发 Just Works 链路加密，不可提前卡住）。
     - **唯一补充**：在 `bleProvisionLoop()` 真正调用 `WiFi.scanNetworks(true)` 前，若 `wifiIsScanning()` 为真，先调用 `wifiConnectAbortScan()`（该函数内部会执行 `esp_wifi_scan_stop()` + `WiFi.scanDelete()` 彻底中止底层扫描并清掉残留结果，防止读到后台选网的陈旧数据），再发起 BLE 列表扫描。
   - `SSIDWriteCallback` / `PassWriteCallback`：保持仅暂存到 `s_pendingSSID` / `s_pendingPass`，此时不落盘、不联网。
   - `DeviceTokenWriteCallback::onWrite`：
     - 读取当前模式 `mode = bleProvisionGetMode()`：
     - **当 `mode == BLE_PROV_OPEN`**：完全沿用现有逻辑（允许写新令牌、空串清除令牌）。
     - **当 `mode == BLE_PROV_AUTO`**：
       - 从 NVS 读已存 `storedToken = prefs.getString(NVS_KEY_DEVICE_TOKEN, "")`；
       - 若 `storedToken.length() == 0`（无鉴权调试态）：`s_sessionTokenVerified = true`，不覆盖 NVS，return；
       - 若 `storedToken.length() > 0`：
         - 若 `token.length() > 0 && constantTimeEquals(token, storedToken)`：置 `s_sessionTokenVerified = true`，日志打 `[BLE] Auto-window device token verified`，return；
         - 否则（含空串试图清除令牌）：置 `s_sessionTokenVerified = false`，**不改 NVS**，调用 `bleProvisionUpdateStatus(BLE_STATUS_ERROR_AUTH_REQUIRED)`，打印拒绝日志（不打令牌本体），return。
   - `ServerURLWriteCallback::onWrite`：
     - 在 `serverUrlValid(url)` 校验之后、**写 NVS 之前**增加守门：
       ```cpp
       if (bleProvisionGetMode() == BLE_PROV_AUTO) {
         Preferences roPrefs;
         roPrefs.begin(NVS_NAMESPACE, true);
         String storedToken = roPrefs.getString(NVS_KEY_DEVICE_TOKEN, "");
         roPrefs.end();
         if (storedToken.length() > 0 && !s_sessionTokenVerified.load()) {
           Serial.println("[BLE] Auto-window commit rejected: device token not verified");
           s_pendingSSID = "";
           s_pendingPass = "";
           bleProvisionUpdateStatus(BLE_STATUS_ERROR_AUTH_REQUIRED);
           return;
         }
       }
       ```
     - 通过守门后，走原有持久化 `server_url` 并分流 `s_credsCb` / `s_serverReloadPending` 的逻辑。
     - **重要线程安全修复**：顺手核对 `s_credsCb(s_pendingSSID, s_pendingPass)`——当前是在 BT 回调里直接调用的。改为与 `s_serverReloadPending` 一样经原子标志转发到 `bleProvisionLoop()`（`loopTask`）执行，避免在 BT 任务中直接调用 `WiFi.begin()` / `Preferences` 写盘，消除跨任务竞态！
       - 用 `static std::atomic<bool> s_credsPending{false};` + `static String s_commitSSID, s_commitPass;`（在置 `s_credsPending = true` 前赋值，消费端用 `exchange(false, std::memory_order_acq_rel)` 后再调用 `s_credsCb(s_commitSSID, s_commitPass)` 并清空）。

---

#### 4.3 [wifi_connect.h](arduino/baby_cry_detector/wifi_connect.h) & [wifi_connect.cpp](arduino/baby_cry_detector/wifi_connect.cpp)

1. **对外接口扩充**（在 `wifi_connect.h`）：
   ```cpp
   typedef void (*WifiNoKnownApCallback)();

   void wifiConnectInit(WifiStatusCallback statusCb, WifiNoKnownApCallback noKnownApCb = nullptr);
   void wifiConnectBegin(const String& ssid, const String& pass);
   void wifiReconnectSaved();
   void wifiConnectAbortScan();    // 供 ble_provision 在 BLE 列表扫描前中断后台选网扫描
   bool wifiIsScanning();          // 是否处于后台选网扫描中
   void wifiLoop();
   bool wifiIsConnected();
   bool wifiHasSavedCredentials();
   String wifiGetIP();
   String wifiGetCurrentSSID();    // 已连接返回 WiFi.SSID()，否则 ""
   int32_t wifiGetRSSI();          // 已连接返回 WiFi.RSSI()，否则 0
   bool wifiIsReconnecting();
   uint32_t wifiGetReconnectCount();
   ```

2. **NVS 多凭据加载、迁移与 MRU 落盘**（在 `wifi_connect.cpp`）：
   - 内存结构：
     ```cpp
     struct WifiCred {
       String ssid;
       String pass;
     };
     static WifiCred s_saved[WIFI_MAX_SAVED];
     static uint8_t  s_savedCount = 0;
     ```
   - `loadSavedCredentials()`（在 `wifiConnectInit` 中调用）：
     - 读 `uint8_t cnt = s_prefs.getUChar(NVS_KEY_WIFI_COUNT, 0);`，钳制 `cnt <= WIFI_MAX_SAVED`。
     - 循环 `0..cnt-1` 读 `w_s{i}` / `w_p{i}`，只保留 `ssid.length() > 0 && pass.length() > 0` 的有效项，存入 `s_saved[s_savedCount++]`。
     - **平滑迁移**：如果 `s_savedCount == 0`，尝试读旧键 `NVS_KEY_WIFI_SSID` 和 `NVS_KEY_WIFI_PASS`；若均非空，写入 `s_saved[0]`，`s_savedCount = 1`，并持久化 `wifi_cnt = 1, w_s0, w_p0`。
   - `saveCredentialMRU(const String& ssid, const String& pass)`（**仅在 `WL_CONNECTED` 时调用**）：
     - 查 `ssid` 是否已在 `s_saved[0..s_savedCount-1]`：
       - 若在下标 `0` 且 `s_saved[0].pass == pass`：**直接 return（零 Flash 擦写）**。
       - 若在下标 `idx > 0`：将 `[0..idx-1]` 后移一位，把 `(ssid, pass)` 放 `[0]`。
       - 若不存在：若 `s_savedCount < WIFI_MAX_SAVED` 则 `s_savedCount++`；将 `[0..s_savedCount-2]` 后移一位，把 `(ssid, pass)` 放 `[0]`。
     - 落盘：`s_prefs.putUChar(NVS_KEY_WIFI_COUNT, s_savedCount)`，遍历 `0..s_savedCount-1` 写 `w_s{i}` / `w_p{i}`；并同步写 `NVS_KEY_WIFI_SSID` / `NVS_KEY_WIFI_PASS` 为 `s_saved[0]`（保持旧版回退兼容）。

3. **显式状态机与完整转换逻辑**（替换旧的零散 bool 标志）：
   ```cpp
   enum WifiState : uint8_t {
     WIFI_IDLE = 0,          // 无已存凭据，或手动配网失败后等待 BLE 断开
     WIFI_SCANNING,          // 后台异步扫描，匹配 NVS 历史列表
     WIFI_CONNECTING_AUTO,   // 按候选列表逐个试连（含隐藏网槽位 0 兜底）
     WIFI_CONNECTING_MANUAL, // BLE 刚写入的新凭据直连
     WIFI_CONNECTED,         // 已连接，监控掉线
     WIFI_BACKOFF_WAIT,      // 退避等待下一轮扫描
   };
   ```
   - **Wi-Fi 事件监听**（`WiFi.onEvent(..., ARDUINO_EVENT_WIFI_STA_DISCONNECTED)`，引入 `<esp_wifi_types.h>`）：
     - 使用 `static std::atomic<bool> s_authFail{false};` 和 `static std::atomic<bool> s_noApFound{false};`。
     - `reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT (15) || reason == WIFI_REASON_AUTH_FAIL (202) || reason == WIFI_REASON_HANDSHAKE_TIMEOUT (204)` → `s_authFail.store(true)`（密码错/认证失败；3.x 下部分 WPA2/WPA3 路由器四次握手超时报 `204` 而非 `15`）。
     - `reason == WIFI_REASON_NO_AP_FOUND (201)` → `s_noApFound.store(true)`（AP 不存在）。
   - **`wifiConnectAbortScan()` 内部契约**（引入 `<esp_wifi.h>`，供 `bleProvisionLoop()` 与 `wifiConnectBegin()` 统一调用）：
     - 若当前在 `WIFI_SCANNING`（或有残留扫描态）：依次执行 `esp_wifi_scan_stop(); WiFi.scanDelete();`，避免底层扫描仍占状态机导致随后 `WiFi.scanNetworks(true)` 撞 `ESP_ERR_WIFI_STATE` 或读到后台选网的陈旧结果；若原状态为 `WIFI_SCANNING`，将 `s_state` 退回 `WIFI_BACKOFF_WAIT`（`s_nextRetryAt = millis() + 2000`）。
   - **候选队列**（同一次扫描结果中命中的已存 Wi-Fi）：
     ```cpp
     struct Candidate {
       uint8_t savedIdx;
       int32_t rssi;
     };
     static Candidate s_candidates[WIFI_MAX_SAVED];
     static uint8_t   s_candCount = 0;
     static uint8_t   s_candPos   = 0;
     static bool      s_tryingHiddenFallback = false;
     ```
   - **各状态精确行为（在 `wifiLoop()` 中轮询）**：
     - **`WIFI_IDLE`**：
       - 若 `s_savedCount > 0 && !bleProvisionIsConnected()`（说明用户手动换网失败后已断开 BLE 离开）：自动切回 `WIFI_BACKOFF_WAIT`（1s 后发起扫描，**自动回滚连回旧网**！）。
     - **`WIFI_BACKOFF_WAIT`**：
       - 到期条件：`(int32_t)(now - s_nextRetryAt) >= 0`。
       - **BLE 互斥守门**：若 `bleProvisionIsConnected() || bleProvisionIsScanning()` → 暂缓发起扫描（`s_nextRetryAt = now + 2000`），不抢射频。
       - 否则：调用 `startBackgroundScan(now)` → `WiFi.mode(WIFI_STA); WiFi.disconnect(false);` 发起 `WiFi.scanNetworks(true)`，成功则进 `WIFI_SCANNING`，失败则 3s 后重试。
     - **`WIFI_SCANNING`**：
       - 调 `int16_t n = WiFi.scanComplete();`。
       - `n == WIFI_SCAN_RUNNING` → return 等待。
       - 若超时 > 10s 或 `n < 0` → `WiFi.scanDelete()`，当作本轮 0 命中处理。
       - `n >= 0`：遍历 `0..n-1` 与 `s_saved[0..s_savedCount-1]` 按 SSID 精确匹配，同一 `savedIdx` 保留最大 RSSI；填满 `s_candidates[0..s_candCount-1]` 后立即 `WiFi.scanDelete()`。
       - 排序策略：**优先 RSSI 降序**；特殊规则：若 `s_saved[0]`（上次成功热点的槽位）在候选中且 `rssi >= -75`，将其置顶（避免多热点信号接近时无谓跳网）。
       - **分支 1（`s_candCount > 0`）**：
         - `s_candPos = 0; s_tryingHiddenFallback = false;`
         - 启动 `s_saved[s_candidates[0].savedIdx]` 连接 → 进 `WIFI_CONNECTING_AUTO`。
       - **分支 2（`s_candCount == 0`，周边未发现任何已知 Wi-Fi）**：
         - `s_noKnownScanStreak++`。
         - 若 `s_noKnownScanStreak < WIFI_NO_AP_STREAK_TO_OPEN_BLE`（第 1 轮 0 命中）：排定 `WIFI_SCAN_RETRY_GAP_MS` (5s) 后进入 `WIFI_BACKOFF_WAIT` 再扫 1 轮（防单次扫描丢包）。
         - 若 `s_noKnownScanStreak == WIFI_NO_AP_STREAK_TO_OPEN_BLE` 且 `!s_autoProvNotified`：
           - 先对 `s_saved[0]` 做一次隐藏 SSID 兜底直连（`s_tryingHiddenFallback = true`，超时 `WIFI_HIDDEN_FALLBACK_TIMEOUT_MS` 10s）→ 进 `WIFI_CONNECTING_AUTO`。
         - 否则（已触发过自动窗，处于低频后台巡检态）：按退避 `30s → 60s` 进入 `WIFI_BACKOFF_WAIT`。
     - **`WIFI_CONNECTING_AUTO`**：
       - 每 `WIFI_SCAN_POLL_INTERVAL_MS` (500ms) 检查一次：
       - `WiFi.status() == WL_CONNECTED`：
         - 调 `saveCredentialMRU(s_currentSSID, s_currentPass)`；
         - `s_everConnected = true; s_reconnectMode = false; s_noKnownScanStreak = 0; s_autoProvNotified = false; s_backoff = WIFI_BACKOFF_FIRST_MS;`
         - `s_state = WIFI_CONNECTED; reportStatus(BLE_STATUS_WIFI_CONNECTED);`
       - 失败判据：超时（隐藏兜底 10s / 常规候选 12s）或 `s_authFail.exchange(false)` 或 `s_noApFound.exchange(false)`：
         - 若 `!s_tryingHiddenFallback && ++s_candPos < s_candCount`：立即尝试下一个候选 `s_candidates[s_candPos]`！
         - 否则（本轮所有在场候选均失败，或隐藏网兜底也失败）：
           - `WiFi.disconnect(false);`
           - 若 `!s_autoProvNotified && !bleProvisionIsConnected() && (s_tryingHiddenFallback || s_noKnownScanStreak >= WIFI_NO_AP_STREAK_TO_OPEN_BLE || s_candCount > 0)`：
             - 注意：① 加上 `!bleProvisionIsConnected()` 防止「仅改服务器」等 BLE 会话中途误触发开窗并空耗 `s_autoProvNotified` 机会（若 BLE 断开后仍断网，下一轮巡检还能正常自动开窗）；② 如果是有已知候选在场但全部连失败（比如家里路由器改了密码），连完一遍所有候选均失败后同样触发 `noKnownApCb()` 开启自动配网窗。
             - `s_autoProvNotified = true; if (s_noKnownApCb) s_noKnownApCb();`
           - 进入 `WIFI_BACKOFF_WAIT`（`s_reconnectMode = true`，退避 `30s → 60s` 低频巡检）。
     - **`WIFI_CONNECTING_MANUAL`**（App 经 BLE 提交新凭据）：
       - `wifiConnectBegin(ssid, pass)`：先调用 `wifiConnectAbortScan()` 中止并清理任何后台扫描残留；置 `s_currentSSID = ssid; s_currentPass = pass; s_manualFailCount = 0; s_state = WIFI_CONNECTING_MANUAL;` 并 `startAttempt(now)` + `reportStatus(BLE_STATUS_CONNECTING_WIFI)`。
       - 每 500ms 检查：
         - `WiFi.status() == WL_CONNECTED`：调 `saveCredentialMRU(s_currentSSID, s_currentPass)`，复位所有失败/自动窗计数，`s_state = WIFI_CONNECTED; reportStatus(BLE_STATUS_WIFI_CONNECTED);`
         - `s_authFail.exchange(false)`：**立即** `WiFi.disconnect(false); reportStatus(BLE_STATUS_ERROR_WIFI_PASS); s_state = WIFI_IDLE;`（不覆盖 NVS，不傻等 30s）。
         - `s_noApFound.exchange(false)` 或超时 `WIFI_MANUAL_ATTEMPT_TIMEOUT_MS` (15s)：
           - `s_manualFailCount++`；若 `< WIFI_MANUAL_MAX_ATTEMPTS` 则重试 `startAttempt(now)`；
           - 达到上限 → `WiFi.disconnect(false); reportStatus(BLE_STATUS_ERROR_WIFI); s_state = WIFI_IDLE;`（不覆盖 NVS；BLE 断开后 `WIFI_IDLE` 自动切回扫描回滚旧网！）。
     - **`WIFI_CONNECTED`**：
       - 若 `WiFi.status() != WL_CONNECTED`：掉线！`s_reconnectMode = true; s_reconnectCount = 0; s_noKnownScanStreak = 0; s_autoProvNotified = false; s_backoff = WIFI_BACKOFF_FIRST_MS;` 排定 3s 后进入 `WIFI_BACKOFF_WAIT`。
   - **`wifiReconnectSaved()`**：
     - 当 `s_savedCount > 0 && !wifiIsConnected() && s_state != WIFI_SCANNING && s_state != WIFI_CONNECTING_AUTO && s_state != WIFI_CONNECTING_MANUAL` 时，立即设 `s_nextRetryAt = millis(); s_state = WIFI_BACKOFF_WAIT;`（若 BLE 此时正连着——因为「仅更新服务器」就是在 BLE 连接中发生的——直接对 `s_saved[0]` 发起直连 `startAttempt` 进入 `WIFI_CONNECTING_AUTO`，避免被 BLE 扫描互斥锁挡住！**务必注意这个边界**）。

---

#### 4.4 [server_link.cpp](arduino/baby_cry_detector/server_link.cpp)

1. 新增 `sendDeviceInfo()`：
   - 简易 JSON 转义 helper（转义 `"`、`\`，控制字符转空格）。
   - 拼装：
     ```cpp
     {"type":"deviceInfo","ssid":"...","ip":"...","rssi":-55}
     ```
     使用 `wifiGetCurrentSSID()`、`wifiGetIP()`、`wifiGetRSSI()`。
   - 在 `serverLinkLoop()` 建连成功分支（`if (tryConnect())` 内，紧跟 `sendListenState()` 后）无条件调用一次 `sendDeviceInfo()`。
   - 确保 `wsSendMasked` 内部缓冲 `static uint8_t masked[256]` 足够（`msg` 用 `char msg[220]` 即可安全容纳 32 字节最坏转义 SSID + IP + RSSI）。

---

#### 4.5 [baby_cry_detector.ino](arduino/baby_cry_detector/baby_cry_detector.ino)

1. **升级 `openProvisionWindow` 支持模式与来源标记**：
   ```cpp
   static bool s_windowFromRemote = false;   // 远程指令开的窗，防旧 WS 闪断重连误关
   static bool s_provisionSubmitted = false; // 本次窗口内是否收到过凭据/配置提交

   static void openProvisionWindow(BleProvisionMode mode = BLE_PROV_OPEN, bool fromRemote = false) {
     s_windowActive = true;
     s_windowUntil = millis() + PROVISION_WINDOW_MS;
     s_windowFromRemote = fromRemote;
     s_provisionSubmitted = false;
     bleProvisionSetMode(mode);
     Serial.printf("[Provision] 配网窗口开启 (mode=%u, remote=%d, %lu 分钟)\n",
                   (unsigned)mode, fromRemote ? 1 : 0,
                   (unsigned long)(PROVISION_WINDOW_MS / 60000UL));
   }
   ```
   - `closeProvisionWindow()`：同步清 `s_windowActive = false; s_windowFromRemote = false; s_provisionSubmitted = false; s_windowMode = BLE_PROV_CLOSED; bleProvisionSetMode(BLE_PROV_CLOSED); led_off();`。
   - **窗口超时（Q1 定稿：不自动续期，2026-11-30 复审反转此前推荐）**：超时分支保持无条件 `closeProvisionWindow()`。理由：自动续期会让断网设备在婴儿房彻夜快闪（LED 与窗口联动）、远程 AUTO 窗可能在断网态被无谓续期，且出厂态仍有 LED 慢闪指示待配网，重开窗走 BOOT 3s。错窗恢复路径 = App 离线引导文案 / BOOT 3s / 巡检期自动窗（`s_autoProvNotified` 复位时机见 §4.3）。
     - `openProvisionWindow` 内仍记录 `static BleProvisionMode s_windowMode = mode;`（采集会话收走窗口的同步复位分支需一并清 `s_windowFromRemote` / `s_provisionSubmitted` / `s_windowMode`，防远程窗标记残留跨窗口生效）。

2. **新增 `onWifiNoKnownAp()` 回调并传入 `wifiConnectInit(onWifiStatus, onWifiNoKnownAp)`**：
   ```cpp
   void onWifiNoKnownAp() {
     if (isFactoryState()) return;          // 出厂态本就是 OPEN 窗
     if (bleProvisionIsConnected()) return; // BLE 会话中不开新窗，避免扰动当前会话与 token 鉴权态
     // 若窗口已开（如用户手动按 BOOT 开了 OPEN 窗，或远程已开窗），不重复开窗、不降级回 AUTO
     if (s_windowActive) return;
     Serial.println("[Provision] 未发现已知 WiFi，自动开启受信任 BLE 配网窗 (5 分钟)");
     openProvisionWindow(BLE_PROV_AUTO, false);
   }
   ```

3. **更新 `onCredentialsReceived`、`onServerConfigOnly`、`onServerCmd`、`onServerLinkState`**：
   - `onCredentialsReceived` 和 `onServerConfigOnly` 中置 `s_provisionSubmitted = true;`。
   - `onServerCmd(const char* cmd)` 增加（**远程指令走 `BLE_PROV_AUTO` 而非 `OPEN`**：无物理接触背书，提交换网需校验 `DEVICE_TOKEN`，防止 BLE 范围内陌生人劫持/覆写令牌；owner 手机缓存有令牌零体验差异，丢失令牌时由 `auth_required` 引导填令牌或按 BOOT 3s）：
     ```cpp
     } else if (strcmp(cmd, "open_provision") == 0) {
       Serial.println("[Cmd] 收到远程指令: 开启受信任配网窗口 (BLE_PROV_AUTO)");
       openProvisionWindow(BLE_PROV_AUTO, true);
     }
     ```
   - `onServerLinkState(bool connected)` 中调整关窗条件（注意：**靠 `s_windowFromRemote` 判断，不要按 `mode == BLE_PROV_OPEN` 判断**，确保远程开的 `AUTO` 窗在未提交新配置前不被旧 WS 闪断重连误关）：
     ```cpp
     if (connected) {
       // 远程开窗后若尚未提交新配置，避免旧连接闪断重连把刚开的窗误关
       if (!s_windowFromRemote || s_provisionSubmitted) {
         closeProvisionWindow();
       }
       startListening();
     }
     ```
   - `onWifiStatus` 中：若是 `BLE_STATUS_WIFI_CONNECTED` 且当前处于 `BLE_PROV_AUTO`（说明在自动窗期间原网络自愈连回了，且此时无 BLE 客户端操作），如果 `!bleProvisionIsConnected()`，等 `server_connected` 关窗即可（或保持现有逻辑由 `onServerLinkState(true)` 统一收口）。

4. **BOOT 键与 `setup()` 检查**：
   - `setup()` 中：出厂态调用 `openProvisionWindow(BLE_PROV_OPEN, false)`；已配网调用 `closeProvisionWindow()`。
   - BOOT 按住 3 秒松手：调用 `openProvisionWindow(BLE_PROV_OPEN, false)`（即使当前处于 `BLE_PROV_AUTO`，按 BOOT 3s 也能升级成 `BLE_PROV_OPEN`，让全新手机也能配网！）。

---

### Phase 2：Node.js Server 改造

#### 4.6 [server/src/ws/handler.js](server/src/ws/handler.js)

1. 新增模块级设备网络元数据存储与指令白名单：
   ```js
   const ALLOWED_DEVICE_CMDS = new Set(['listen_on', 'listen_off', 'open_provision']);
   let deviceMeta = { ssid: '', ip: '', rssi: null, updatedAt: 0 };
   ```
2. 处理 ESP32 上报的 `deviceInfo` 消息（在 `ws.on('message')` 内）：
   ```js
   if (msg.type === 'deviceInfo' && clientType === 'esp32') {
     const ssid = typeof msg.ssid === 'string' ? msg.ssid.slice(0, 64) : '';
     const ip = typeof msg.ip === 'string' ? msg.ip.slice(0, 45) : '';
     const rssi = typeof msg.rssi === 'number' && Number.isFinite(msg.rssi) ? Math.round(msg.rssi) : null;
     deviceMeta = { ssid, ip, rssi, updatedAt: Date.now() };
     return;
   }
   ```
3. ESP32 断开清理（在 `ws.on('close')` 中 `esp32Client === ws` 分支）：
   - 重置 `deviceMeta = { ssid: '', ip: '', rssi: null, updatedAt: 0 };`。
4. WS `cmd` 分支加白名单校验：
   - 若 `!ALLOWED_DEVICE_CMDS.has(msg.cmd)`，回复 `{ type: 'error', code: 'BAD_REQUEST', message: '不支持的设备指令' }` 并 return。
5. 导出两个函数供路由层调用：
   ```js
   /** 供 REST 接口向在线设备下发控制指令；返回是否发送成功 */
   export function sendCommandToEsp32(cmd) {
     if (!ALLOWED_DEVICE_CMDS.has(cmd)) return false;
     if (esp32Client && esp32Client.readyState === esp32Client.OPEN) {
       esp32Client.send(JSON.stringify({ type: 'cmd', cmd }));
       return true;
     }
     return false;
   }

   /** 供 /api/baby/device 返回设备实时网络信息 */
   export function getDeviceMeta() {
     return { ...deviceMeta };
   }
   ```

#### 4.7 [server/src/routes/baby.js](server/src/routes/baby.js) & [server/src/index.js](server/src/index.js)

1. `createBabyRoutes(detector, dataStore, familyStore, wsBridge = {})`：
   - 引入 `ApiError`（从 `../services/errors.js`）和 `requireFamilyToken`（从 `../services/auth.js`）。
   - 工具函数 `rssiToBars(rssi)`：`>= -60 → 4`，`>= -70 → 3`，`>= -80 → 2`，`< -80 → 1`。
   - 增强 `GET /device`：
     ```js
     router.get('/device', (_req, res) => {
       const isOnline = detector.status !== 'offline';
       const meta = typeof wsBridge.getDeviceMeta === 'function' ? wsBridge.getDeviceMeta() : null;
       const hasMeta = isOnline && meta && (meta.ssid || meta.ip || meta.rssi !== null);
       ok(res, {
         name: 'ESP32 婴儿监护器',
         connectionText: isOnline ? '已连接 · 正常' : '未连接',
         signalStrength: hasMeta && meta.rssi !== null ? rssiToBars(meta.rssi) : (isOnline ? 4 : 0),
         isOnline,
         ...(hasMeta ? { ssid: meta.ssid, ip: meta.ip, rssi: meta.rssi } : {}),
       });
     });
     ```
   - 新增 `POST /device/open-provision`（**仅所有者可调用**）：
     ```js
     const ownerGuard = familyStore ? requireFamilyToken(familyStore, { requireOwner: true }) : (_req, _res, next) => next();

     router.post('/device/open-provision', ownerGuard, (_req, res) => {
       const sent = typeof wsBridge.sendCommandToEsp32 === 'function'
         && wsBridge.sendCommandToEsp32('open_provision');
       if (!sent) {
         throw new ApiError(
           503,
           '设备当前离线，请等待设备自动开启配网窗口或按住设备 BOOT 键 3 秒',
           'DEVICE_OFFLINE',
         );
       }
       ok(res, { sent: true, windowSec: 300 });
     });
     ```
2. `server/src/index.js`：
   - 从 `./ws/handler.js` 额外导入 `sendCommandToEsp32`、`getDeviceMeta`。
   - 更新挂载行：
     ```js
     app.use('/api/baby', familyGuard, createBabyRoutes(detector, dataStore, familyStore, {
       sendCommandToEsp32,
       getDeviceMeta,
     }));
     ```
3. 补充自动化测试（在 `server/test/auth.test.mjs` 或新增 `server/test/device-provision.test.mjs`）：
   - 无 token 调 `POST /api/baby/device/open-provision` → `401 UNAUTHORIZED`
   - 成员（member）调 `POST /api/baby/device/open-provision` → `403 FORBIDDEN`
   - 所有者（owner）且 ESP32 未连 WS 时调 `POST /api/baby/device/open-provision` → `503 DEVICE_OFFLINE`
   - 所有者（owner）且模拟 ESP32 WS 在线时调 `POST /api/baby/device/open-provision` → `200 code:0 data.sent === true`，且模拟 ESP32 收到 `{"type":"cmd","cmd":"open_provision"}`；模拟 ESP32 上报 `deviceInfo` 后，`GET /api/baby/device` 返回对应 `ssid`/`ip`/`rssi`。

---

### Phase 3：uni-app 前端改造

#### 4.8 [uniapp/src/api/baby.ts](uniapp/src/api/baby.ts)

1. 扩展 `DeviceData`：
   ```ts
   export interface DeviceData {
     name: string;
     connectionText: string;
     signalStrength: number;
     isOnline: boolean;
     ssid?: string;
     ip?: string;
     rssi?: number;
   }
   ```
2. 新增远程开窗接口：
   ```ts
   export function openDeviceProvision(): Promise<{ sent: boolean; windowSec: number }> {
     return http.post<{ sent: boolean; windowSec: number }>('/api/baby/device/open-provision').then(res => res.data);
   }
   ```

#### 4.9 [uniapp/src/hooks/useBLE.ts](uniapp/src/hooks/useBLE.ts)

- 在 `pair()` 的错误分流块（L504-529 附近）新增 `auth_required` 分支：
  ```ts
  if (provisionError.value === 'auth_required') {
    statusText.value = '自动配网需验证设备令牌';
    return { success: false, message: 'auth_required' };
  }
  ```

#### 4.10 [uniapp/src/pages/device-detail/index.vue](uniapp/src/pages/device-detail/index.vue)

1. 导入 `openDeviceProvision`（从 `@/api/baby`）。
2. 「连接信息」卡（L223-240）：
   - `WiFi 网络` 值展示 `device.ssid || '--'`；**非成员（`!isMember`）** 时该行可点击（`@tap="onChangeWifi"`），右侧紧跟「更换」主色文字 + `chevron-right` 图标。
   - `设备 IP` 值展示 `device.ip || '--'`。
   - `信号强度` 值展示 `device.rssi != null ? `${device.rssi} dBm` : '--'`。
3. 实现 `onChangeWifi()`（带防重入锁 `openingProvision`）：
   - **情况 1：设备在线（`isOnline.value` 为 true）**：
     - 调 `openDeviceProvision()`（期间 `uni.showLoading({ title: '正在开启配网窗口...' })`，`finally` 中 `uni.hideLoading()`）。
     - 成功 → `uni.showToast({ title: '已开启设备配网窗口（5 分钟）', icon: 'none' })`，延迟 400ms 后 `uni.navigateTo({ url: '/pages/pairing/index?mode=change-wifi&autoScan=1' })`。
     - 失败（设备刚离线等）→ 走下方离线引导弹框。
   - **情况 2：设备离线（或远程开窗返回离线）**：
     - 弹 `uni.showModal`：
       - `title: '更换 Wi-Fi'`
       - `content: '设备当前离线，无需重置设备。\n若设备已带到新 Wi-Fi 环境，通电约 15 秒后会自动开启蓝牙配网窗口；也可按住板子 BOOT 键 3 秒（黄灯快闪）松手后立即扫描。'`
       - `confirmText: '前往扫描'`
       - 确认后 `uni.navigateTo({ url: '/pages/pairing/index?mode=change-wifi&autoScan=1' })`。

#### 4.11 [uniapp/src/pages/pairing/index.vue](uniapp/src/pages/pairing/index.vue)

1. 从 `@dcloudio/uni-app` 补充导入 `onLoad`。
2. 新增页面模式状态：
   ```ts
   const isChangeWifiMode = ref(false);
   let autoScanPending = false;

   onLoad((query) => {
     isChangeWifiMode.value = query?.mode === 'change-wifi';
     autoScanPending = query?.autoScan === '1';
   });
   ```
   - 导航栏标题改为动态：`{{ isChangeWifiMode ? '更换 Wi-Fi' : '设备配对' }}`。
   - 在 `onShow` 中检查：若 `autoScanPending && currentStep.value === 'scan' && !scanning.value && bleBlocked.value !== 'denied'`，将 `autoScanPending = false` 并调用 `void startScanFlow()`。
3. 调整 `onSelectDevice` 内 500ms 后的 `readDeviceInfo` 分支（L334-341）：
   ```ts
   if (isChangeWifiMode.value) {
     // 更换 Wi-Fi 模式：强制进入选网/输密码，折叠服务器与令牌（沿用本机缓存值）
     reuseWifi.value = false;
     showAdvanced.value = false;
     void preselectCurrentWifi();
   }
   else if (deviceHasWifi.value) {
     reuseWifi.value = true;
     showAdvanced.value = true; // 原有逻辑：直接展开服务器/令牌输入，一键提交
   }
   else {
     reuseWifi.value = false;
     void preselectCurrentWifi();
   }
   ```
4. 调整 `onStartPair` 的 `auth_required` 错误提示（L401-429）：
   ```ts
   else if (result.message === 'auth_required') {
     showAdvanced.value = true;
     showToast('自动配网需核验设备令牌：请在高级设置填写 DEVICE_TOKEN，或按住设备 BOOT 键 3 秒重开配网');
   }
   ```
5. 优化 `timeout` 态底部提示文案（L659）：
   - 改为：`提示：已配网设备换网无需重置——新环境通电 ~15 秒自动开窗，或按住 BOOT 键 3 秒（黄灯快闪）松手`

---

## 5. 验证与自检清单（交付前必须全部跑通）

### 5.1 编译与静态检查（必跑）
1. **ESP32 固件双环境编译**（仓库根目录执行；Mac 上 `pio` 路径为 `~/.platformio/penv/bin/pio`）：
   ```bash
   ~/.platformio/penv/bin/pio run
   ~/.platformio/penv/bin/pio run -e baby_cry_detector_prod
   ```
   要求：零编译错误、零未定义符号；`baby_cry_detector_prod`（`ENABLE_COLLECT_SERVER=0`）同样通过。
2. **Server 自动化测试**（在 `server/` 目录执行）：
   ```bash
   pnpm test
   ```
   要求：所有已有测试 + 新增 `open-provision` 与 `deviceInfo` 测试全部 PASS。
3. **uni-app 静态与类型检查**（在 `uniapp/` 目录执行）：
   ```bash
   pnpm run lint
   pnpm run type-check
   ```
   要求：零 ESLint error、零 Vue/TS 类型错误。

### 5.2 真机验收场景（供人工烧录后回归）
1. **平滑迁移**：旧固件升级新固件后不断电/不擦 NVS，重启应自动迁移旧单条凭据到槽位 0 并正常联网。
2. **多 Wi-Fi 无感切换**：依次配好 Wi-Fi A 和 Wi-Fi B；关掉 B（或拿到 A 覆盖区）后上电，观察串口日志 `[WiFi]` 应在 3~5 秒内扫描命中并自动连上 A，且零 NVS 重复写入（再次重启同网日志无写盘）。
3. **新环境自动开窗 + 令牌防蹭网**：带到一个未存过的新环境（或关闭 A/B），上电约 15~20 秒串口应打印自动开启 `BLE_PROV_AUTO`（LED 快闪）；
   - 清空 App 的 `DEVICE_TOKEN` 尝试提交 → 应被拒并报 `auth_required`；
   - 填回正确 `DEVICE_TOKEN` 提交新 Wi-Fi C → 成功连网，原 A/B 保留在槽位 1/2。
4. **换网输错密码防变砖**：连接 BLE 提交一个错误密码的 Wi-Fi → App 立即收到行内「密码错误」提示；此时断开 BLE 退出 App，板子应在数秒内自动回滚连回原本在场的旧 Wi-Fi。
5. **在线一键换网**：设备在线时，进入 App「设备详情」→ 确认能看到真实 SSID / IP / RSSI → 点「更换」→ 板子串口打印收到 `open_provision` 并开启 `BLE_PROV_AUTO`（`mode=1, remote=1`）5 分钟窗 → App 自动跳到「更换 Wi-Fi」并扫描 → 连上后直接停在选网输入密码态（未跳进「沿用当前 WiFi」），持有 `DEVICE_TOKEN` 的 owner App 无感换网成功，无令牌手机提交被拒并报 `auth_required`。
