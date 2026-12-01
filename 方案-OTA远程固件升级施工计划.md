# 方案：ESP32-S3 远程 OTA 固件升级施工计划

> 创建日期：2026-12-01  
> 对应路线图：`todo-产品.md` P1-5（OTA 升级链路）& P1-8 残留（固件版本号遥测）  
> 核心决策：**仅所有者手动触发** · **开发机脚本经 SSH/SCP 发版** · **HTTPS Pull 单通道下载 + Server 代推实时进度**

---

## 1. 背景与既有基础

当前项目已完成 OTA 所需的全部底层前置条件，无需改动分区表，也不会擦除已配网设备的 NVS：

| 层次 | 当前状态 | 关键文件 |
|------|----------|----------|
| Flash 双槽分区 | 已就绪：`otadata`(8KB) + `app0`(3MB, `0x10000`) + `app1`(3MB, `0x310000`) | `partitions_n16r8.csv`、`platformio.ini` |
| 设备加密传输与鉴权 | 已就绪：`WiFiClientSecure` + 8 根 CA 集合 + SNTP 校时 + NVS `DEVICE_TOKEN` | `arduino/baby_cry_detector/tls_roots.h`、`server_link.cpp` |
| 服务端鉴权分层 | 已就绪：`requireFamilyToken({ requireOwner: true })` 与 `verifyDeviceToken()` | `server/src/services/auth.js` |
| 遥测与指令通路 | 已就绪：`deviceInfo` 建连上报 + `ALLOWED_DEVICE_CMDS` 白名单 | `server/src/ws/handler.js`、`server/src/routes/baby.js` |
| App 入口 UI 壳 | 已就绪：设备详情页预留琥珀色固件更新条（`firmwareUpdate`） | `uniapp/src/pages/device-detail/index.vue` |

**本方案唯一目标**：打通「开发机一键编译上传 → App 发现新版本 → 所有者手动点升级 → 板子安全刷写备用槽并校验重启 → App 看到实时进度与升级结果」的完整闭环，同时守住「不断电变砖、不暴露公网上传口、不因双 TLS 耗尽内部 RAM」三条底线。

---

## 2. 总体架构与时序

```text
[开发机 scripts/publish-firmware.mjs]
   │ 1. pio run -e baby_cry_detector_prod
   │ 2. 计算 firmware.bin 的 size + sha256，生成 manifest.json
   │ 3. scp 原子上传到 VPS server/firmware/（先传 .tmp 再 mv）
   ▼
[Server: server/firmware/]  ← 只读挂载/本地目录，无任何 HTTP 上传接口
   │
   │ 4. App 进设备详情页 GET /api/baby/device
   │    返回 fwVersion + firmwareUpdate({ version, notes, size }) + otaState
   │
   │ 5. 仅所有者点击「立即更新」→ 确认弹框 → POST /api/baby/ota/trigger
   ▼
[Server] 校验 owner + 设备在线 + 存在更高版本 + 当前空闲
   │ 6. WS 下发 { type:"cmd", cmd:"ota_update", version, size, sha256 }
   ▼
[ESP32] 收到 ota_update → 写入待升级任务（loop 异步执行）
   │ 7. 停 EI 推理 / 停局域网采集 / 停 BLE 广播 → 主动断开 WS（释放 ~45KB TLS 内部堆）
   │ 8. 蓝灯慢闪，发起单条 HTTPS GET /api/ota/firmware.bin
   │    Header: Authorization: Bearer <DEVICE_TOKEN>, Accept-Encoding: identity
   ▼
[Server] 流式下发 .bin（fs.createReadStream）
   │ 9. 服务端按发送字节数节流广播 WS { type:"otaProgress", state:"downloading", percent } → [App]
   │ 10. 流发送完成 → 广播 { type:"otaProgress", state:"rebooting" }
   ▼
[ESP32] 4KB 分块写入备用槽 (Update / esp_ota_write) + 实时算 SHA-256 + 每块喂 TWDT 看门狗
   │ 11. 校验：size 匹配 + 镜像魔数 0xE9 + SHA-256 逐字节一致
   │     ├─ 通过：Update.end(true) 翻 otadata 指针 → ESP.restart()
   │     └─ 失败：Update.abort() → 重连 WS → 上报 { type:"otaStatus", ok:false, error }
   ▼
[ESP32 新固件启动]
   │ 12. 连 WiFi + 连 wss 握手成功 → 调 esp_ota_mark_app_valid_cancel_rollback() 锁定新槽
   │ 13. 上报 deviceInfo（含新 fwVersion）
   ▼
[Server] 比对 deviceMeta.fwVersion === targetVersion
   │ 14. 广播 { type:"otaProgress", state:"done", version } → [App 提示升级成功、隐藏更新条]
```

### 关键架构决策说明

1. **为什么升级前先断 WS，改由 Server 代推下载进度？**
   - ESP32-S3 同时维持两条 `WiFiClientSecure` TLS 会话需消耗 ~90KB 内部 RAM，与 WiFi/音频缓冲叠加极易握手失败或堆碎片崩。
   - 断开 WS 后只保留一条 HTTPS 下载连接，内存预算与平时一致；同时 Server 流式发包天然掌握 `bytesSent / totalSize`，可直接向在线 App 推送真实进度百分比，无需设备另开上报通道。
2. **为什么用本地脚本 + SSH/SCP 上传，不做管理端上传接口？**
   - 单设备自用场景，不在公网暴露任何写固件接口可彻底消除「上传恶意固件」攻击面；VPS 的 `systemd` 服务目录仍可维持只读/最小权限边界（仅 `server/firmware/` 由部署账号写入，Node 进程只读）。
3. **防变砖三道保险**
   - **双槽隔离**：只写非运行槽，中途断电/断网重启仍进旧槽。
   - **SHA-256 强校验**：下载完必须与下发指令中的 `sha256` 完全一致才翻 `otadata`。
   - **启动健康确认（Rollback）**：新固件不在 `setup()` 立即确认有效，而是等 `wss` 首次建连成功（或出厂态无凭据跳过）才调用 `esp_ota_mark_app_valid_cancel_rollback()`；若新固件导致崩溃或联网失效，下次复位自动回滚旧槽。

---

## 3. 接口与数据契约

### 3.1 固件清单文件 `server/firmware/manifest.json`

```json
{
  "version": "1.1.0",
  "file": "baby_cry_detector-1.1.0.bin",
  "size": 1843200,
  "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "notes": "支持远程 OTA 升级；优化联网稳定性",
  "publishedAt": 1764556800000
}
```

校验规则（`otaStore.js` 启动与读取时严格校验）：
- `version`：合法语义化版本 `^\d+\.\d+\.\d+$`
- `file`：仅允许单层文件名 `^[a-zA-Z0-9._-]+\.bin$`（严禁路径穿越 `..` / `/`）
- `size`：正整数且 `<= 3 * 1024 * 1024`（`0x300000`，匹配 `app0`/`app1` 槽上限），且等于磁盘文件实际 `stat.size`
- `sha256`：64 位小写十六进制

### 3.2 REST 接口

| 方法与路径 | 鉴权 | 说明 |
|------------|------|------|
| `GET /api/baby/device` | `familyGuard`（owner/member） | 在原字段基础上新增 `fwVersion`、`firmwareUpdate`、`otaState` |
| `POST /api/baby/ota/trigger` | `familyGuard` + `ownerGuard` | 手动触发升级；检查设备在线、有更高版本、当前非升级中；通过 WS 下发 `ota_update` |
| `GET /api/ota/firmware.bin` | **仅 `DEVICE_TOKEN`**（`Authorization: Bearer` / `X-Api-Key`） | 供 ESP32 流式下载当前 manifest 指向的 `.bin`；强制 `Cache-Control: no-store`、`Content-Type: application/octet-stream`、显式 `Content-Length` |

**`GET /api/baby/device` 新增字段示例**：
```json
{
  "name": "ESP32 婴儿监护器",
  "connectionText": "已连接 · 正常",
  "signalStrength": 4,
  "isOnline": true,
  "ssid": "ExampleWiFi",
  "ip": "192.0.2.10",
  "rssi": -58,
  "fwVersion": "1.0.0",
  "firmwareUpdate": {
    "version": "1.1.0",
    "notes": "支持远程 OTA 升级；优化联网稳定性",
    "size": 1843200
  },
  "otaState": {
    "state": "idle",
    "targetVersion": null,
    "percent": 0,
    "error": null,
    "updatedAt": 0
  }
}
```
> 约束：`firmwareUpdate` 仅在「`isOnline && fwVersion` 已知 且 `latest > fwVersion`」时返回对象，否则返回 `null`（兼容尚未升级的旧固件，旧固件不上报 `fwVersion` 时不误报升级条）。

**`POST /api/baby/ota/trigger` 错误码**：
- `403 FORBIDDEN`：非所有者调用
- `503 DEVICE_OFFLINE`：设备当前离线
- `409 OTA_IN_PROGRESS`：正在升级中，防重复触发
- `404 NO_FIRMWARE_UPDATE`：未部署固件或设备已是最新版本

### 3.3 WebSocket 消息协议

1. **ESP32 → Server（建连上报，扩展既有 `deviceInfo`）**：
   ```json
   { "type": "deviceInfo", "ssid": "ExampleWiFi", "ip": "192.0.2.10", "rssi": -58, "fwVersion": "1.0.0" }
   ```
2. **Server → ESP32（仅由 `/api/baby/ota/trigger` 下发）**：
   ```json
   { "type": "cmd", "cmd": "ota_update", "version": "1.1.0", "size": 1843200, "sha256": "<64-hex>" }
   ```
   > 安全红线：App 通过 WS 直接发 `{ type:"cmd", cmd:"ota_update" }` 必须被拒绝（不加入 App 可透传的 `ALLOWED_DEVICE_CMDS`），防止绕过版本/哈希校验或注入假参数。
3. **ESP32 → Server（失败重连后上报，可选但建议实现）**：
   ```json
   { "type": "otaStatus", "ok": false, "error": "sha256_mismatch", "version": "1.0.0" }
   ```
4. **Server → App（实时进度广播）**：
   ```json
   {
     "type": "otaProgress",
     "state": "triggered | downloading | rebooting | done | failed",
     "version": "1.1.0",
     "percent": 45,
     "error": null
   }
   ```
   - `downloading`：Server 流式写出 `.bin` 时节流发送（每增加 ≥5% 或间隔 ≥500ms 推一次，避免刷爆 WS）。
   - 超时兜底：触发后 15s 内设备未发起下载 → `failed (device_no_response)`；下载完成后 120s 内设备未以新版本重连 → `failed (reboot_timeout)`。

---

## 4. 分阶段施工计划

### 阶段 0：前置核查（半小时，无业务代码改动）

- [ ] **核查 pioarduino 3.1.0 预编译 bootloader 的回滚支持**：
  - 在真机串口打印 `esp_ota_get_running_partition()` 与 `esp_ota_get_state_partition()` 返回值，确认当前板卡镜像是否启用 `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`。
  - 若已启用：按计划走 `esp_ota_mark_app_valid_cancel_rollback()` 自动回滚保护。
  - 若预编译 bootloader 未启用该宏：记录结论，在阶段 2 保留 `esp_ota_mark_app_valid_cancel_rollback()` 兼容调用（不报错），并通过「断电恢复旧槽 + SHA-256 强校验 + 发版前真机验证」保证安全，后续按需决定是否定制 bootloader。
- [ ] **更新 `.gitignore`**：
  - 根 `.gitignore` 增加 `server/firmware/` 与 `.ota-publish.env`（本地部署目标配置，含 VPS 地址/用户，严禁入库）。

---

### 阶段 1：固件版本号统一 + Server 固件托管与触发接口

**目标**：三端打通版本号遥测与服务端 OTA 状态机；不涉及刷写 Flash，完全可自动化单测验收。

#### 1.1 固件侧版本号注入
- [ ] `platformio.ini`：
  - 在 `[env:baby_cry_detector]` 和 `[env:baby_cry_detector_prod]` 的 `build_flags` 统一加入 `-DFW_VERSION=\"1.0.0\"`（注意：`extends` 不会合并 `build_flags`，两个环境必须同步维护，或在 `config.h` 中设 `#ifndef FW_VERSION` 兜底并通过版本文件/脚本同步）。
- [ ] `arduino/baby_cry_detector/ble_provision.cpp`：
  - 第 627 行 `"\"version\":\"1.0\","` 改为使用 `FW_VERSION` 宏。
- [ ] `arduino/baby_cry_detector/server_link.cpp`：
  - `sendDeviceInfo()` 报文追加 `\"fwVersion\":\"%s\"`（校验 `msg[220]` 缓冲区余量，可扩至 `240`，保持 `< wsSendMasked` 的 256 字节上限）。

#### 1.2 Server 侧实现
- [ ] 新增 `server/src/services/otaStore.js`：
  - `getManifest()`：读取 `process.env.FIRMWARE_DIR || join(..., '../../firmware')` 下的 `manifest.json`，校验字段与 `.bin` 文件完整性（缓存或按 `mtimeMs` 自动刷新，发版无需重启 Node）。
  - `compareSemver(a, b)` & `getAvailableUpdate(currentVersion)`。
  - OTA 运行态管理：`getOtaState()`、`markTriggered(manifest)`、`updateDownloadProgress(bytesSent, totalBytes)`、`markRebooting()`、`onDeviceConnected(fwVersion)`、`onDeviceOtaStatus(payload)`、`resetOnTimeout()`。
- [ ] 修改 `server/src/ws/handler.js`：
  - `deviceMeta` 增加 `fwVersion: ''`，`deviceInfo` 分支解析并限制长度（`slice(0, 24)`），建连上报后通知 `otaStore.onDeviceConnected(fwVersion)`。
  - 新增处理 ESP32 上行 `msg.type === 'otaStatus'`，转交 `otaStore.onDeviceOtaStatus(msg)`。
  - 新增导出 `sendOtaCommandToEsp32({ version, size, sha256 })`（内部直发给 `esp32Client`，**不加入 App 可透传的 `ALLOWED_DEVICE_CMDS`**）和 `notifyOtaProgress(payload)`（`broadcastToApps`）。
  - `init` 帧可按需附带当前 `otaState`（正在升级时新打开的 App 立即可见进度）。
- [ ] 修改 `server/src/routes/baby.js` & 新增 `server/src/routes/ota.js`：
  - `GET /api/baby/device` 返回 `fwVersion`、`firmwareUpdate`、`otaState`。
  - `POST /api/baby/ota/trigger`（挂 `ownerGuard`）：校验条件并调用 `sendOtaCommandToEsp32`。
  - `server/src/routes/ota.js` 挂载到 `/api/ota`（独立设备令牌中间件，**不走 `familyGuard`**）：实现 `GET /api/ota/firmware.bin` 流式下载 + 进度回调 + 中断错误处理。
- [ ] 修改 `server/src/index.js`：装配 `otaStore`、`/api/ota` 路由与 WS 桥接。
- [ ] 新增契约测试 `server/test/ota.test.mjs`：
  - 覆盖：`manifest.json` 校验与非法文件名拦截、`compareSemver`、`GET /api/baby/device` 版本比对（有更新 / 已最新 / 旧固件无版本号）、`POST /api/baby/ota/trigger`（owner 成功 / member 403 / 离线 503 / 无更新 404 / 并发 409）、`GET /api/ota/firmware.bin`（无/错 `DEVICE_TOKEN` 401 / 正确令牌流式下载 + 字节一致 + WS `otaProgress` 广播）、新版本 `deviceInfo` 上线收敛 `done`、超时收敛 `failed`。
  - **测试隔离红线**：所有测试必须通过 `makeDataDir` + `FIRMWARE_DIR` + `FAMILY_DATA_FILE` 隔离在临时目录，禁止读写本地真实文件。

**阶段 1 验收标准**：
- `cd server && pnpm test` 全部通过；
- `pio run` 与 `pio run -e baby_cry_detector_prod` 编译通过，串口及 `GET /api/baby/device` 可读到真实 `fwVersion`。

---

### 阶段 2：ESP32 OTA 下载与刷写引擎（核心）

**目标**：实现断电不砖、防看门狗复位、SHA-256 校验、TLS 校验、失败自恢复的固件 OTA 模块。

#### 2.1 新增模块 `arduino/baby_cry_detector/ota_updater.h` / `.cpp`
- [ ] 同步将 `+<ota_updater.*>` 加入 `platformio.ini` 的 `build_src_filter`！
- [ ] 对外接口：
  - `void otaConfirmBootIfPending()`：在 `onServerLinkState(true)` 时调用（幂等），确认新槽有效，取消自动回滚标记；串口打印当前运行分区（`app0`/`app1`）与 `FW_VERSION`。
  - `void otaRequestUpdate(const char* version, size_t size, const char* sha256)`：校验参数合法性并置待执行标记（不阻塞 WS 回调）。
  - `bool otaHasPending()` / `void otaRunPending()`：由 `loop()` 调用，执行阻塞式安全升级流程。
  - `bool otaPopLastError(char* out, size_t outLen)`：失败后重连 WS 时取走上次失败码，经 `otaStatus` 上报给服务端。
- [ ] `otaRunPending()` 内部严格执行顺序：
  1. **防重入与参数校验**：校验 `size > 0 && size <= 0x300000`、`strlen(sha256) == 64`。
  2. **释放系统资源**：
     - 回调主固件暂停 EI 推理（`inferStop()`）、关闭配网窗口/停 BLE 广播（如开启）、停局域网采集客户端；
     - 调用 `serverLinkSuspendForOta()` 主动断开 WS，释放静态 `WiFiClientSecure` 占用的内部堆；
     - 打印 `ESP.getFreeHeap()` 与最大连续内部堆块，便于真机诊断。
  3. **拼装下载 URL**：
     - 从 NVS `server_url` 复用同一 host/port/TLS 口径（`wss://` → `https://`，`ws://` → `http://`），固定路径 `/api/ota/firmware.bin`（**绝不接受下行 JSON 里的任意第三方 URL**，防止 SSRF / 劫持到外部服务器）。
  4. **流式下载 + 写 Flash + SHA-256**：
     - 使用 `WiFiClientSecure`（配置 `TLS_ROOT_CA_BUNDLE`，同 `server_link.cpp`，严禁 `setInsecure()`）+ `HTTPClient`（或手写轻量 HTTP/1.1 GET）；
     - 请求头携带 `Authorization: Bearer <DEVICE_TOKEN>`、`Accept-Encoding: identity`、`Connection: close`；
     - 校验 `httpCode == 200` 且 `contentLength == (int)expectedSize`；
     - 调用 `Update.begin(expectedSize, U_FLASH)`，开启 `mbedtls_sha256_context`；
     - 以 4KB 缓冲循环读取：
       - 首块校验 `buf[0] == 0xE9`；
       - `mbedtls_sha256_update` → `Update.write(buf, n)` → **`esp_task_wdt_reset()`**；
       - 每写 ~128KB 切一次蓝灯亮灭作为肉眼可见进度，并打印一次进度日志；
       - 连续 15 秒无可读字节视为网络卡死，立即 `Update.abort()` 退出；
  5. **最终校验与切槽**：
     - 确认总写入字节 `written == expectedSize`；
     - 计算最终 64 位小写 hex SHA-256，与 `expectedSha256` 常量时间比对；
     - 不匹配 → `Update.abort()`，记错误 `sha256_mismatch`；
     - 匹配 → `Update.end(true)`（写入校验通过且更新 `otadata` 指向新槽）→ 绿灯常亮 300ms → `ESP.restart()`。
  6. **失败自恢复（任一步失败时）**：
     - 清理 HTTP/TLS 客户端，确保 `Update.abort()`；
     - 记录错误码供上报；
     - 调用 `serverLinkResumeAfterOta()` 恢复 WS 重连，交由主循环自动恢复监听推理（零人工介入）。

#### 2.2 修改 `server_link.h` / `.cpp` 与 `baby_cry_detector.ino`
- [ ] `server_link.cpp`：
  - `handleFrame` 识别 `cmd == "ota_update"`，额外提取 `version`、`size`、`sha256` 调 `otaRequestUpdate(...)`；
  - 新增 `serverLinkSuspendForOta()` / `serverLinkResumeAfterOta()`（暂停 `serverLinkLoop` 自动重连并关闭现有 socket，升级失败后恢复）；
  - 新增 `serverLinkSendOtaError(const char* err)`（重连成功后若有上次失败码，发送 `{"type":"otaStatus","ok":false,"error":"..."}`）。
- [ ] `baby_cry_detector.ino`：
  - `onServerLinkState(true)` 中调用 `otaConfirmBootIfPending()` 和待报失败状态补发；
  - `loop()` 顶部检查 `if (otaHasPending()) { otaRunPending(); return; }`。

**阶段 2 真机验收清单**：
- [ ] 局域网 `http://` 下将 `1.0.0` 无线升级至 `1.0.1` 成功，串口确认分区从 `app0` 切到 `app1`，再升级至 `1.0.2` 切回 `app0`；
- [ ] 公网 `wss://`（生产 VPS + Caddy + Cloudflare）下完成一次真实无线升级，检查 Cloudflare 未对 `.bin` 启用 gzip 压缩导致 `Content-Length` 丢失；
- [ ] 故意篡改 `manifest.json` 的 `sha256` 触发升级：板子拒绝翻槽、不断链砖、30 秒内自动重连 WS 并恢复监护，服务端收到 `sha256_mismatch`；
- [ ] 下载到 ~50% 时直接拔掉 USB 断电，再插电：板子仍从旧槽正常启动、联网、监护（验证断电不砖）。

---

### 阶段 3：App 端交互闭环 + 一键发布脚本

#### 3.1 App 侧改造（`uniapp/`）
- [ ] `uniapp/src/api/baby.ts`：
  - 扩展 `DeviceData` 类型：`fwVersion?: string`、`firmwareUpdate?: { version: string; notes?: string; size?: number } | null`、`otaState?: OtaStateData`；
  - 新增 `triggerFirmwareOta(): Promise<{ accepted: boolean; version: string }>` 调用 `POST /api/baby/ota/trigger`。
- [ ] `uniapp/src/hooks/useBabyMonitor.ts`：
  - `WsMessage['type']` 增加 `'otaProgress'`，可选透出最新 `otaProgress` 或供 `device-detail` 消费（如在 `device-detail` 升级期间轮询 `GET /api/baby/device` 每 1.5s 刷新 `otaState`，不强依赖首页 WS 跨页事件总线，实现更简单稳定、切页回来也能无缝续接进度！）。
- [ ] `uniapp/src/pages/device-detail/index.vue`：
  - 连接信息卡追加一行「固件版本」（展示 `v1.0.0` 或 `--`）；
  - `firmwareUpdate` 改为绑定接口返回的 `device.firmwareUpdate`（**仅所有者显示琥珀更新条**，成员视角隐藏）；
  - 点击更新条「立即更新」→ 弹出确认框（展示目标版本、更新说明 `notes`、提示「升级约需 1 分钟，期间设备会重启并短暂离线，请勿断电」）；
  - 确认后调 `triggerFirmwareOta()`，进入升级态弹框/进度条（下载中 XX% → 校验并重启中… → 升级成功 / 失败原因 + 重试按钮），期间每 1.5s 轮询 `fetchDevice()` 直到 `otaState.state` 落定为 `done` 或 `failed`（`onHide` / `onBeforeUnmount` 清理轮询定时器）。
- [ ] 遵循 `AGENTS.md` 样式与跨端约束：
  - 颜色全部用 `uni.scss` token / `colors.ts`，禁止硬编码 hex；
  - 按钮用共享 `<AppButton>`；
  - 提交前跑 `pnpm run lint && pnpm run type-check`。

#### 3.2 一键发版脚本（开发机 → VPS）
- [ ] 新增 `scripts/publish-firmware.mjs`（纯 Node ESM，零三方依赖）及配置模板 `.ota-publish.env.example`：
  - `.ota-publish.env.example`（占位模板，可入库）：
    ```env
    OTA_SSH_HOST=<VPS_HOST>
    OTA_SSH_USER=<VPS_USER>
    OTA_SSH_PORT=22
    OTA_REMOTE_DIR=/path/to/server/firmware
    ```
  - 真实目标放在本地 `.ota-publish.env`（已加入 `.gitignore`，严禁提交）。
  - 执行示例：
    ```bash
    node scripts/publish-firmware.mjs --version 1.1.0 --notes "支持远程 OTA 升级"
    ```
  - 脚本流程：
    1. 校验版本号格式（`^\d+\.\d+\.\d+$`）并同步检查/传入编译环境；
    2. 调用 PlatformIO 编译生产固件（`pio run -e baby_cry_detector_prod`，自动探测 Mac/WSL 的 `~/.platformio/penv/bin/pio`）；
    3. 校验 `firmware.bin` 大小 `<= 3MB`、首字节 `0xE9`，计算 `sha256`；
    4. 生成 `manifest.json`；
    5. 通过 `scp` **先传临时文件再原子 `mv`**（先传 `.bin.tmp` → `mv` 成目标 `.bin` → 最后传 `manifest.json.tmp` → `mv` 成 `manifest.json`，保证设备永远不会读到写了一半的固件或悬空 manifest）；
    6. 支持 `--dry-run`（仅本地编译并生成产物与 `manifest.json`，不上传，方便先在局域网联调）。

---

## 5. 风险点与应对预案

| 风险 | 应对措施 |
|------|----------|
| **Cloudflare / Caddy 自动压缩或缓冲 `.bin`** | 响应头显式设 `Content-Type: application/octet-stream`、`Content-Length`、`Cache-Control: no-store`，ESP32 请求头带 `Accept-Encoding: identity`，并在真机联调阶段实测公网下载字节数与 `Content-Length` 一致 |
| **升级中 TWDT 30s 看门狗误触发复位** | 下载建连超时限制 10s，读流与写 Flash 每 4KB 块内调用 `esp_task_wdt_reset()`；`Update.begin` 擦除 Flash 期间若耗时较长需在开始前先喂一次狗 |
| **内部 RAM 碎片导致 OTA TLS 握手失败** | 升级前强制 `inferStop()` + 关 BLE/采集 + 断开 WS 释放 `s_tlsClient`；若 `WiFiClientSecure` 连接仍报堆不足，记录失败并自动恢复 WS，不重启死循环 |
| **旧固件（无 `fwVersion`）上线误触发更新条** | `GET /api/baby/device` 在 `fwVersion` 为空时不返回 `firmwareUpdate`（旧固件首次需通过 USB 刷入带 OTA 能力的基准版 `1.0.0`） |
| **Caddy 反代超时** | 固件体积约 1.8~2.2MB，宽带下下载约 5~20s，远低于 Caddy/Cloudflare 100s 读超时；仍需在弱网环境下实测一次 |
| **安全与凭据泄露** | `server/firmware/` 与 `.ota-publish.env` 均进 `.gitignore`；固件下载仅认 `DEVICE_TOKEN`；触发升级仅认 `owner`；固件绝不接受下行任意 URL |

---

## 6. 建议提交拆分

为便于 Code Review 与按阶段回滚，建议拆成 3 个独立提交：
1. `feat(ota): 固件版本号注入 + server OTA 托管与触发接口（阶段 1）`
2. `feat(firmware): ESP32 HTTPS Pull OTA 刷写引擎与防回滚确认（阶段 2）`
3. `feat(ota): App 固件更新交互闭环 + 一键发布脚本（阶段 3）`
