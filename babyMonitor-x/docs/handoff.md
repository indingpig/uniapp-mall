# babyMonitor-x 迁移交接文档

> **交接日期**：2026-12-28（晚间收工）  
> **当前分支**：`feat/babymonitor-x`（已全部通过 Gitleaks 扫描并推送至 `origin/feat/babymonitor-x`）  
> **总体阶段**：**Phase 0 ～ Phase 6 P1 及 P2 核心项（正式版 `v2.0.0` 自有证书打包、旧版 `v1.0.3` 原地覆盖升级、HMS Push 取 Token 与离线强杀收推验通、历史/统计性能优化、设计目录规范化、历史详情页按 PRD 落地）已全部完成**；剩余收尾：**用自有证书打 `v2.0.1 (201)` 正式发布包并做正式包真机验收，随后合入主分支**。

---

## 1. 当前仓库与分支状态

### 1.1 Git 状态

- **当前分支**：`feat/babymonitor-x`，已同步推送至 `origin/feat/babymonitor-x`；全量 12 个业务页 + 4 个主 Tab + 7 个公共组件 + 4 个 UTS 插件均已迁完并移除 3 个已退役开发探针页；
- **本轮已完成并推送的核心提交**：
  - 固件侧：Wi-Fi 15dBm 发射功率上限提前生效与底层 IDF 回落（`e4b3857`）、WS2812 RMT 静态单槽缓冲与 300µs 锁存复位加固（`a225b3b`）；
  - App 稳定性与硬件闭环：配对页 `DEVICE_TOKEN` 拉取竞态/跨服隔离/过期刷新（`809fa38`）、`firmware` 多根 `<template>` 改 `<view>`（`5ca463f` / `bc74a50`）、`CustomTabBar` 退栈后台过渡空白修复（`32fc008`）、`family-share` 列表崩溃与二维码保存相册修复（`6097bb0`）、`uts-wavrec` 44B WAV 头 `fmt `/回补长度/截断修复（`095b5ec`）、`useBabyMonitor` WS 建连同步设备元信息（`af69b93`）；
  - Phase 6 P2 与性能优化：覆盖升级本地存储反序列化加固、`HistoryTab` 40 条分批加载/行内去 `<AppIcon>` 子组件与动态 `:style`/`<list-item type>` 及 `StatsTab` 今日明细折叠、`v2.0.0 (200)` 正式发布配置（`__UNI__F18597F` + 正式图标 + `.env.production.example` + 清理 3 个探针页）、仓库根目录 `design/` 规范化（原 `uniapp/disign/` 迁移并更正拼写）及历史页轻预览/详情页 PRD + 5 屏高清设计稿（HTML + PNG）。
- **工作区既有未跟踪文件（不属于本迁移任务，切勿误暂存/删除）**：
  - `WYT_HIS_UNIAPP_HANDOFF.md`、`WYT_HIS_UNIAPP_PLAN.md`、`baby-monitor_v1.0.2_20261204.apk`、`local/`
- **双轨冻结原则**：`../uniapp/` 处于冻结窗口，仅线上 P0 阻塞问题允许改动（须带 `[sync-x]` 前缀并登记在 [README.md](../README.md) §6）；本次仅同步了 `design/` 迁移涉及的 3 个脚本/ESLint 路径。

### 1.2 本地质量守卫现状（全绿）

在 `babyMonitor-x/` 目录下均可秒级执行：

```bash
pnpm run type-check        # tsc --noEmit：0 错误
pnpm test                  # node --test + tsx：66 / 66 通过
pnpm run check:ucss        # 静态合规扫描：75 文件，0 违规
pnpm run gen:iconfont      # 读取仓根 ../design/宝宝监控App-图标库/ 生成 38 字形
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

### 正式包与调试基座现状

- **正式发布包 `v2.0.0`（`versionCode: 200`）**：
  - 包名 `com.sheldon.babycry`，正式 `appid: __UNI__F18597F`，使用本机自有证书（`~/.keystores/babycry.keystore`，未入库）打包，包体 25.5 MB（本地产物 `babyMonitor-x/unpackage/release/apk/babyMonitor-x_v2.0.0.apk`，已 gitignore）；
  - 已于 2026-12-28 通过 `adb install -r` **原地覆盖升级**手机原装 `uniapp v1.0.3 (103)` → `v2.0.0 (200)`，冷启零崩溃、旧版存储平滑承接；
  - 已打开「推送通知」，`HMSPushLog` 返回 `pkgName: com.sheldon.babycry, appId: 120100525 → setResult:0`（彻底消除 `6003`）；目前手机端为避免办公室误响已将「哭声提醒」关闭，「推送通知」保持开启。
- **自定义调试基座 `v1.0.2`（`versionCode: 102`）**：测试 `appid: __UNI__1942E4D`，包名 `uni.app.UNI1942E4D`，已编入 16 个内置模块 + 4 个最新 UTS 插件（含修复后的 `uts-wavrec`）；已用于热推验收 `HistoryTab` / `StatsTab` 列表性能优化（`dumpsys gfxinfo` 实测 1,627 条下 `Slow UI thread: 104 → 0`、`Missed Vsync: 77 → 0`、`P95 = 15ms`、消除 1.2s 白屏）。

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

### P2：Phase 6 剩余终验与下一步需求（交接入口）

1. **旧版 APK 覆盖升级与正式配置**：✅ 已完成真机验收（2026-12-28）
   - `manifest.json` 已切回正式 `appid: __UNI__F18597F`、`宝宝监护器`、`2.0.0 (200)`、正式图标，移除 3 个探针页，加固 `storage.ts` / `family.ts` / `monitorSettings.ts` 反序列化；自有证书包原地覆盖 `v1.0.3` 零崩溃。
2. **HMS Push 终验**：✅ 已完成真机验收（2026-12-28）
   - ✅ 真机取 Token 已通（`setResult:0`，零 `6003`）；
   - ✅ **强杀 + 熄屏离线收推已通**：打开设置页「哭声提醒」后 `am force-stop com.sheldon.babycry`（`stopped=true`、`pidof` 无进程）→ 熄屏 → 服务端状态 `awake → crying` 触发 `[HMS] 离线推送 → sent`（华为受理 code `80000000`）→ 手机收到华为通道通知「宝宝哭了 / 检测到哭声，点开看看宝宝的状态」（通知 channel 为 `com.huawei.android.pushagent90072`，通知栏展示正常）。测试机未设置锁屏密码，亮屏直接进桌面，故锁屏样式未截图，但强杀离线送达链路已实测通过。测试完成后已把手机端「哭声提醒」恢复关闭（服务端 `cryAlertEnabled=false`）。
3. **历史页轻预览 + 当日全量详情页**：🟡 已按拍板落地实现，待 `v2.0.1` 正式包验收
   - 拍板结论：Q1 预览上限 **30 条**；Q2「查看全部 ›」**仅 `eventCount > 30` 时显示**；Q3 标配分类筛选 + 精确起止时间，并加 **「仅看有效事件（≥1分钟）」** 与 **正倒序切换**；
   - 已落地：`utils/historyTimeline.ts`（时间线模型/分类/有效事件/排序）、`utils/historyCache.ts`（最近 3 天内存缓存 + 今日 60s 过期）、`tests/historyTimeline.test.ts`、`views/tabs/HistoryTab.uvue`（固定 30 条轻预览 + 溢出引导条）、`pages/history-detail/index.uvue`（已登记 `pages.json`）；
   - 真机（`uni.app.UNI1942E4D` 调试基座）已验证：2000+ 条数据下主 Tab 仅 30 条 + 溢出引导条、0ms 缓存首屏、分类胶囊横向滚动、仅看有效事件过滤、正倒序切换、空态与重置筛选、40 条触底分批加载、返回后回历史 Tab；待自有证书打正式包复验；
   - 需求文档：[docs/history-detail-prd.md](./history-detail-prd.md)；5 屏高保真设计稿：[design/宝宝监控App-历史页轻预览与详情-设计稿.html](../../design/宝宝监控App-历史页轻预览与详情-设计稿.html) / [.png](../../design/宝宝监控App-历史页轻预览与详情-设计稿.png)。
4. **分支收尾**：`README.md` §6 `[sync-x]` 清单为空；待 `v2.0.1` 正式包验收后合入主分支。

---

## 4. 关键踩坑与编码红线速查

全部 11 类真机实战踩坑案例（含冷启动 `:style` 闪退、TabBar 后台过渡空白、Vapor `CDOMThread` 空指针 `SIGSEGV`、`bin-bluetooth` `@UTSJS.keepAlive`、`uts-wavrec` 44B WAV 头损坏与 `uni-file-system` 降级）与排障三板斧均已完整沉淀至 **[docs/vapor-pitfalls.md](./vapor-pitfalls.md)**。

---

## 5. 本地环境搭建与常用命令（交接速查）

### 5.1 换机 / 新环境必配的本地忽略文件（勿提交）

1. **`babyMonitor-x/.env.development` & `.env.production`**：分别复制自 `.env.development.example` / `.env.production.example`，填入联调与正式生产 `VITE_WS_URL` / `VITE_API_BASE_URL`（正式云打包走 `.env.production`）；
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
