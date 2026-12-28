# babyMonitor-x 迁移交接文档

> **交接日期**：2026-12-28  
> **当前分支**：`feat/babymonitor-x`（本地提交均未 `git push`，已通过 Gitleaks 扫描）  
> **总体阶段**：**Phase 0 ～ Phase 5 已全部完成，Phase 6 P0/P1 硬件联调与视觉回归已基本闭环**，现进入 **Phase 6 P2（30 分钟+ 保活长稳、正式包名/签名切换、旧版覆盖升级与 HMS Push 终验）**。

---

## 1. 当前仓库与分支状态

### 1.1 Git 状态

- **当前分支**：`feat/babymonitor-x`，全量 12 个业务页 + 4 个主 Tab + 7 个公共组件 + 4 个 UTS 插件代码均已迁移并经真机实测；
- **本轮 Phase 6 联调与验收已落盘的关键修复**（均已拆分为独立原子 commit，尚未推送远程）：
  - 固件侧：Wi-Fi 15dBm 发射功率上限提前生效与底层 IDF 回落（`e4b3857`）、WS2812 RMT 静态单槽缓冲与 300µs 锁存复位加固（`a225b3b`）；
  - App 配网与稳定性：配对页 `DEVICE_TOKEN` 拉取竞态/跨服缓存隔离/过期刷新（`809fa38`）、`firmware` 运行态与底部操作区多根 `<template>` 改具体 `<view>`（`5ca463f` 及后续底部收口）、退栈回首页 `CustomTabBar` 后台过渡丢失修复（`32fc008`）、`family-share` Vapor 列表崩溃与二维码保存相册落盘修复（`6097bb0`）、`uts-wavrec` 44B WAV 头 `fmt `/回补长度/截断修复、`useBabyMonitor` WS 建连同步设备元信息修复；
- **工作区既有未跟踪文件（不属于本迁移任务，切勿误暂存/删除）**：
  - `WYT_HIS_UNIAPP_HANDOFF.md`、`WYT_HIS_UNIAPP_PLAN.md`、`baby-monitor_v1.0.2_20261204.apk`、`local/`
- **双轨冻结原则**：`../uniapp/` 处于冻结窗口，仅线上 P0 阻塞问题允许改动（须带 `[sync-x]` 前缀并登记在 [README.md](../README.md) §6）。

### 1.2 本地质量守卫现状（全绿）

在 `babyMonitor-x/` 目录下均可秒级执行：

```bash
pnpm run type-check        # tsc --noEmit：0 错误
pnpm test                  # node --test + tsx：51 / 51 通过
pnpm run check:ucss        # 静态合规扫描：76 文件，0 违规
node scripts/check-uts.mjs # 4 个 UTS 插件本地 Kotlin 编译全通过
```

---

## 2. 已完成里程碑总览

| 阶段 | 核心交付 | 状态 |
| --- | --- | --- |
| **Phase 0** | 工程初始化、`.gitignore`、`tsconfig.json`、UTS 类型壳 `types/*.d.ts`、单测框架 | 已完成 |
| **Phase 1** | 底层真机探针、`scripts/scan-legacy.mjs` 基线扫描、纯 TS 基础层（`api/`、`constants/`、`utils/`、`hooks/`）与 `App.uvue` | 已完成 |
| **Phase 2** | 清除全部 `plus.*` / `APP-PLUS` / `H5`；4 个 UTS 插件（`uts-keepalive`、`uts-wavrec`、`uts-hms-push`、`bin-bluetooth`）适配蒸汽模式；本地 `scripts/check-uts.mjs` 守卫与自定义基座 | 已完成（硬件长稳项转入 Phase 6） |
| **Phase 3** | UCSS 样式底座（`px`/`%`、零 `rpx`/`gap`/`sticky`/后代选择器）、38 枚自制图标字体 + 10 张 3x PNG 插画、7 个 `easycom` 公共组件（`AppIcon`/`AppButton`/`AppField`/`AppSwitch`/`AppModal`/`AppSheet`/`CustomTabBar`）、真机 Go/No-Go 评审 = **GO** | 已完成 |
| **Phase 4** | 主壳 `pages/home/index.uvue` + 4 个主 Tab 视图（`HomeTab`/`HistoryTab`/`StatsTab`/`SettingsTab`）+ 认证 3 页（`login`/`register`/`account`） | 已完成并经真机实测 |
| **Phase 5** | 全部 8 个二级页迁入并手工登记 `pages.json`：<br>第一批：`family-join-success`、`family-share`（零依赖纯 TS 二维码 PNG 编码器 `utils/qrcode.ts`）、`background-guard`、`device-detail`<br>第二批：`firmware`、`pairing`（彻底移除 `@dcloudio/uni-ui`）、`ble-test`、`collect`（`<list-view>` 日志 + 移除 `wavStream.ts`） | 已完成（全部 15 页含 3 个探针页在 HBuilderX 5.39 零警告编译通过） |

### 自定义调试基座现状

- **最新基座**：`v1.0.2`（`versionCode: 102`，测试 `appid: __UNI__1942E4D`，包名 `uni.app.UNI1942E4D`，云端调试证书），已于 2026-12-28 云端打包并安装至华为测试机（含修复后的 `uts-wavrec` WAV 头逻辑）；
- **本地产物路径**（已被 `.gitignore` 忽略）：`babyMonitor-x/unpackage/debug/android_debug_vapor.apk`；
- **本次摇树已打入全部 16 个内置模块**：
  `uni-storage`、`uni-prompt`、`uni-exit`、`uni-keyboard`、`uni-clipboard`、`uni-media`、`uni-showLoading`、`uni-getAppAuthorizeSetting`、`uni-openAppAuthorizeSetting`、`uni-websocket`、`uni-network`、`uni-getSystemInfo`、`uni-scanCode`、`uni-arrayBufferToBase64`、`uni-form`、`uni-list-view` + 全部 4 个 UTS 插件。

---

## 3. 待办清单与接手优先级（Phase 6）

### P0：收口 BLE 配网闭环 — ✅ 已完成真机验收（2026-12-28）

- 已完成 `pages/pairing/index.uvue` 与 `utils/firmwarePush.ts` 的 `DEVICE_TOKEN` 自动拉取回填、并发防重入、跨服缓存隔离与过期刷新；
- 真机 + ESP32-S3 实测完整配网（BLE 扫描 → 连接 → 周边 Wi-Fi 列表 → 凭据下发 → `server_connected` → 成功弹框）与在线远程 `open_provision` + 「沿用当前 Wi-Fi」均全线跑通；板端 10 分钟连续推理堆稳态、15dBm 发射功率上限与 WS2812 RMT 锁存均实测通过。

### P1：Phase 5 第二批与新基座能力真机实测 — ✅ 已完成真机验收（2026-12-28）

1. **固件版本页 `pages/firmware/index.uvue`（LAN 直推 OTA）**：✅ 通过
   - 实测完整 LAN 直推 OTA（`v1.0.0 → v1.0.13`）：手机 64KB Range 分段下载 → 32KB 分片直推（58 分片、`1,897,504 B`、`33.5s @ 55 KB/s`）→ SHA-256 校验翻槽重启 → 回连确认「升级成功」，全程零崩溃；验完已刷回本地最新固件。
2. **数据采集页 `pages/collect/index.uvue` 与 `pages/ble-test/index.uvue`**：✅ 通过
   - 实测 `BOOT 3s` 开窗后 BLE 自动寻址 → `uts-wavrec` 原生直录建连 → `/rms` 实时电平 → 录音落盘零丢帧 → `<list-view>` 日志与 `uni-clipboard` 复制日志；
   - 并在 `v1.0.2` 基座上逐字节核验落盘 `background_002.wav`（`598,060 B`）前 44 字节：`RIFF` / `598,052` / `WAVE` / `fmt ` / `data` / `598,016` 完全合法；
   - `ble-test` 实测蓝牙初始化、扫描启停与日志渲染零崩溃。
3. **家庭共享页 `pages/family-share/index.uvue` 与全页视觉回归**：✅ 通过
   - 实测纯 TS 二维码直显、`uni-clipboard` 复制邀请文案、新建/撤销待确认邀请零崩溃、`uni-media` 保存二维码到 Android MediaStore 相册；
   - 4 个主 Tab（`HomeTab`/`HistoryTab`/`StatsTab`/`SettingsTab`）与二级页（`device-detail`/`background-guard`/`account` 含修改称呼与修改密码弹框）全量截屏视觉回归零崩溃，已同步修复 `HomeTab` WS 直连时设备卡副标题停留在「等待连接」的问题。

### P2：Phase 6 剩余终验与正式签发（下一步重点）

1. **后台保活长稳测试**：华为 EMUI 与常规 Android 息屏 / 切后台 30 分钟+，确认 `:keepalive` 独立进程 WebSocket 心跳（当前已在 `background-guard` 验证常驻服务「运行中」、实时连接「在线」）与哭声通知送达；
2. **切回正式发布配置**：
   - `manifest.json` 切回正式 `appid`（`__UNI__F18597F`）、正式包名与正式发布签名，并评估是否移除/隐藏 3 个开发探针页（`poc-probe`/`phase2-probe`/`phase3-probe`）；
   - **旧版 APK 覆盖升级测试**：在装有旧版 `uniapp/` APK 的手机上直接覆盖安装 `babyMonitor-x` 正式包，验证 `uni.getStorageSync` 既有登录态与缓存反序列化兼容（若异常须优雅降级重登，不得白屏/闪退）；
   - **HMS Push 终验**：在正式包名 + AGC 注册签名 SHA-256 下验证冷启取 Token 上报与强杀离线收推（当前调试基座报 `6003: certificate fingerprint error` 属预期）；
3. **分支收尾**：核销 [README.md](../README.md) §6 `[sync-x]` 清单（当前为空），经人工确认后再执行 `git push` 或合并分支。

---

## 4. 关键踩坑与编码红线速查

全部 11 类真机实战踩坑案例（含冷启动 `:style` 闪退、TabBar 后台过渡空白、Vapor `CDOMThread` 空指针 `SIGSEGV`、`bin-bluetooth` `@UTSJS.keepAlive`、`uts-wavrec` 44B WAV 头损坏与 `uni-file-system` 降级）与排障三板斧均已完整沉淀至 **[docs/vapor-pitfalls.md](./vapor-pitfalls.md)**。

---

## 5. 本地环境搭建与常用命令（交接速查）

### 5.1 换机 / 新环境必配的本地忽略文件（勿提交）

1. **`babyMonitor-x/.env.development`**：复制自 `.env.development.example`，填入联调服务端 `VITE_WS_URL` 与 `VITE_API_BASE_URL`；
2. **`babyMonitor-x/.uts-compile-libs/<pluginId>/`**（仅运行本地 `check-uts.mjs` 时需要）：
   - `uts-keepalive/`、`uts-wavrec/`：放入与 uni-app x 基座同版本的 `okhttp-3.12.12.jar` + `okio-1.15.0.jar`；
   - `uts-hms-push/`：放入 HMS `push` / `base` / `opendevice` 三个 aar。

### 5.2 HBuilderX 5.39 常用 CLI 命令（Mac）

> 务必将 **`babyMonitor-x/` 目录**作为独立项目导入 HBuilderX（勿导入外层仓库根）；调用 `cli` 时**不要接管道**（`| tail` 等会导致缓冲假死）；HBuilderX 空闲 10 分钟+ 后首推易僵死，建议先重启 HBuilderX 再推。

```bash
# 1. 打开工程
/Applications/HBuilderX.app/Contents/MacOS/cli open
/Applications/HBuilderX.app/Contents/MacOS/cli project open --path <babyMonitor-x 绝对路径>

# 2. 真机运行（复用本地自定义调试基座，console 实时回流）
/Applications/HBuilderX.app/Contents/MacOS/cli launch app-android \
  --project <babyMonitor-x 绝对路径> --playground custom --customType local --deviceId <adb设备ID>

# 3. 云端重打自定义基座（新增 uni.* 内置模块或修改 UTS 原生代码后执行；先递增 manifest.json versionCode）
/Applications/HBuilderX.app/Contents/MacOS/cli pack \
  --project <babyMonitor-x 绝对路径> --platform android --iscustom true \
  --android.packagename uni.app.UNI1942E4D --android.androidpacktype 3 --async true --json true

# 4. 查询并拉取云端打包产物
/Applications/HBuilderX.app/Contents/MacOS/cli pack artifact \
  --project <babyMonitor-x 绝对路径> --ticket <ticket> --json true
```

### 5.3 仓库安全红线（见根目录 [AGENTS.md](../../AGENTS.md)）

- 严禁提交真实服务器域名/内网 IP、账号令牌、`DEVICE_TOKEN`、设备 MAC/序列号、签名证书或原始录音；
- 每次提交前须显式路径 `git add`、完整检查 `git diff --cached`，并执行 Gitleaks 扫描：
  ```bash
  gitleaks git --staged --redact --verbose --config .gitleaks.toml
  ```
- 未经明确授权不得执行 `git push` 或修改远程分支历史。
