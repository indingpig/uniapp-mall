# babyMonitor-x 迁移交接文档

> **交接日期**：2026-12-27  
> **当前分支**：`feat/babymonitor-x`（`HEAD`: `f25e934`，领先 `origin/feat/babymonitor-x` **12 个本地提交**，尚未 `git push`）  
> **总体阶段**：**Phase 0 ～ Phase 5 已全部完成**，现已正式进入 **Phase 6（硬件联调终验、视觉回归与正式签发）**。

---

## 1. 当前仓库与分支状态

### 1.1 Git 状态

- **当前分支**：`feat/babymonitor-x`，已跟踪工作区完全干净；
- **领先远程的 12 个本地提交（按时间倒序）**：
  1. `f25e934` `fix(babyMonitor-x): 加固 BLE 连接超时与配对页并升级 1.0.1`
  2. `89ab2ed` `feat(babyMonitor-x): 完成 Phase 5 第二批 4 个硬件与调试页迁移`
  3. `861818b` `docs(babyMonitor-x): 沉淀 uni-app x 蒸汽模式真机踩坑与多方案复盘手册`
  4. `93f7fd8` `fix(babyMonitor-x): 改用纯 display 切换主 Tab 面板消除真机帧抖动`
  5. `3ab5b6e` `fix(babyMonitor-x): 移除主壳离场 forwards 动画修复切回已访问 Tab 空白页`
  6. `1baf6bf` `feat(babyMonitor-x): 完成 Phase 5 第一批 4 个家庭共享与设备信息页迁移`
  7. `3fa658c` `fix(babyMonitor-x): 修复已登录冷启动可空 :style 闪退与历史时间线状态图标映射`
  8. `d1bbe76` `feat(babyMonitor-x): 完成 Phase 4 Step 4b 其余 3 个主 Tab（History/Stats/Settings）迁移并接入主壳`
  9. `a3d6118` `feat(babyMonitor-x): 完成 Phase 4 Step 4b 认证链路 3 页（login/register/account）迁移`
  10. `69bec1b` `feat(babyMonitor-x): 完成 Phase 4 Step 4a 主 Tab 容器壳与 HomeTab 样板迁移`
  11. `9d25ab4` `fix(babyMonitor-x): 替换废弃 CSS lines 为 max-lines 并收口输入弹框软键盘行为`
  12. `2e8bd51` `fix(babyMonitor-x): 修复蒸汽模式编译问题并更新 Phase 1~3 真机 Go/No-Go 验收进度`
- **工作区既有未跟踪文件（不属于本迁移任务，切勿误暂存/删除）**：
  - `WYT_HIS_UNIAPP_HANDOFF.md`、`WYT_HIS_UNIAPP_PLAN.md`、`baby-monitor_v1.0.2_20261204.apk`
- **双轨冻结原则**：`../uniapp/` 处于冻结窗口，仅线上 P0 阻塞问题允许改动（须带 `[sync-x]` 前缀并登记在 [README.md](../README.md) §6）。

### 1.2 本地质量守卫现状（全绿）

在 `babyMonitor-x/` 目录下均可秒级执行：

```bash
pnpm run type-check   # tsc --noEmit：0 错误
pnpm test             # node --test + tsx：44 / 44 通过
pnpm run check:ucss   # 静态合规扫描：76 文件，0 违规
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

- **最新基座**：`v1.0.1`（`versionCode: 101`，测试 `appid: __UNI__1942E4D`，包名 `uni.app.UNI1942E4D`，云端调试证书），已于 2026-12-24 云端打包并安装至华为测试机；
- **本地产物路径**（已被 `.gitignore` 忽略）：`babyMonitor-x/unpackage/debug/android_debug_vapor.apk`；
- **本次摇树已打入全部 16 个内置模块**：
  `uni-storage`、`uni-prompt`、`uni-exit`、`uni-keyboard`、`uni-clipboard`、`uni-media`、`uni-showLoading`、`uni-getAppAuthorizeSetting`、`uni-openAppAuthorizeSetting`、`uni-websocket`、`uni-network`、`uni-getSystemInfo`、`uni-scanCode`、`uni-arrayBufferToBase64`、`uni-form`、`uni-list-view` + 全部 4 个 UTS 插件。

---

## 3. 待办清单与接手优先级（Phase 6）

### P0：收口 BLE 配网最后一步（预计 15 分钟）

- **现状**：2026-12-24 真机 + ESP32 实测，BLE 扫描 → 连接 → 发现全部 11 个特征值（7 个配网特征值全映射） → 切入 Wi-Fi 页零崩溃 → 读 `DeviceInfo` → 刷新周边 Wi-Fi 列表 → 下发凭据 → 板子上报 `connecting_wifi` → `wifi_connected` **已全线跑通**。
- **未完成点**：因为 `babyMonitor-x` 是独立空沙盒，本机 `CACHE_KEY.DEVICE_TOKEN` 为空，提交时未携带生产环境的 `DEVICE_TOKEN`，板子停在 `wifi_connected` 未能进入 `server_connected`。
- **推荐改动**：
  - 在 `babyMonitor-x/pages/pairing/index.uvue` 中复用 Phase 2 已迁入的 `ensureDeviceToken()`（见 [utils/firmwarePush.ts](../utils/firmwarePush.ts)，调用受 `ownerGuard` 保护的 `GET /api/baby/device-token`）；
  - 当 `deviceToken.value` 为空且当前已登录 Owner 账号时，自动从服务端拉取并回填缓存；用户若在「高级设置」中手动输入，仍以手填值为准；
  - 改动完成后热推真机，验证完整配网走到 `server_connected` 与成功弹框（含「沿用当前 Wi-Fi」、更换 Wi-Fi 模式与扫码填 Wi-Fi）。

### P1：Phase 5 第二批与新基座能力真机实测（需连接手机 + ESP32）

1. **固件版本页 `pages/firmware/index.uvue`（LAN 直推 OTA）**
   - 实测设备在线/最新态展示、检查更新、以及完整 **LAN 直推 OTA**（手机 64KB Range 分段下载 → 32KB 分片推送板子 → SHA-256 校验翻槽重启 → 回连确认新版本）。
   - **前置预防**：`firmware/index.uvue` 的 3 步升级进度条目前仍使用 `<template v-for="(label, i) in STEP_LABELS">` 内嵌套 `<AppIcon v-if> / <text v-else>`，与 `pairing` 此前触发 `CDOMThread` `SIGSEGV` 的模板结构高度相似，建议实测前先参照 `pairing` 将其展开为 3 个静态 `<view>`。
2. **数据采集页 `pages/collect/index.uvue` 与 `pages/ble-test/index.uvue`**
   - 实测进页 BLE 自动寻址读板子 IP → `uts-wavrec` 原生直录长音频 WAV 落盘（确认零丢样与回读校验通过）→ `<list-view>` 日志滚动与「复制日志」（验证 `uni-clipboard` 新模块）。
3. **家庭共享页 `pages/family-share/index.uvue` 新基座能力复验**
   - 复测「复制邀请码/链接」（`uni-clipboard`）与「保存二维码到相册」（`uni-media` / `uni.saveImageToPhotosAlbum`），以及 `HomeTab` 剪贴板自动识别 6 位加入码。

### P2：Phase 6 视觉回归、正式签发与长稳终验

1. **核心页视觉截屏比对**：主壳 4 Tab、登录/注册/账号、家庭共享、设备详情、固件版本、蓝牙配对在 Android 真机的状态栏避让、底部安全区、字体图标与圆角投影核对；
2. **切回正式发布配置**：
   - `manifest.json` 切回正式 `appid`（`__UNI__F18597F`）、正式包名与正式发布签名；
   - **旧版 APK 覆盖升级测试**：在装有旧版 `uniapp/` APK 的手机上直接覆盖安装 `babyMonitor-x` 正式包，验证 `uni.getStorageSync` 既有登录态与缓存反序列化兼容（若异常须优雅降级重登，不得白屏/闪退）；
   - **HMS Push 终验**：在正式包名 + AGC 注册签名 SHA-256 下验证冷启取 Token 上报与强杀离线收推（当前调试基座报 `6003: certificate fingerprint error` 属预期）；
3. **后台保活长稳测试**：华为 EMUI 与常规 Android 息屏 / 切后台 30 分钟+，确认 `:keepalive` 独立进程 WebSocket 心跳与哭声通知送达；
4. **文档与分支收尾**：核销 [README.md](../README.md) §6 `[sync-x]` 清单，同步最新踩坑记录，并经人工确认后再执行 `git push` 或合并分支。

---

## 4. 关键踩坑与编码红线速查

已有 7 类完整案例与真机排障三板斧（`logcat -b crash` / `JSConsole` / `screencap`）详见 **[docs/vapor-pitfalls.md](./vapor-pitfalls.md)**。以下补充 **2026-12-24 联调新发现的两条关键坑位**（尚未合并进 `vapor-pitfalls.md`，接手时务必知晓）：

### 新坑 A：`bin-bluetooth` 在蒸汽模式（`lang="ts"`）下持续回调被一次销毁

- **现象**：`discoverServices()` 始终只回调第 1 个系统特征值（`count = 1`），后续全部业务特征值被丢弃，报「未找到配对服务」；同理 `startScan` / `observe` 在回调触发 1 次后即失效。
- **根因**：HBuilderX 5.39 蒸汽模式 V2 桥接生成器（`genProxyCodeV2`）只读取 `interface.uts` 接口方法上的 JSDoc **`/** @UTSJS.keepAlive */`**，不会从 `app-android/index.uts` 的实现类继承 `@UTSJS.keepAlive`，导致 `app-service.js` 中 `registerUTSInterface` 将三者全部标为 `keepAlive: false`。
- **修复**：已在 `f25e934` 对 [uni_modules/bin-bluetooth/utssdk/interface.uts](../uni_modules/bin-bluetooth/utssdk/interface.uts) 的 `IScanner.startScan`、`IPeripheral.discoverServices`、`IPeripheral.observe` 补齐 `/** @UTSJS.keepAlive */`（仅影响 JS 代理层，免重打基座）。
- **注意**：`bin-bluetooth` 是插件市场插件（v1.5.0，上游 `binbinbox/bluetooth-uts`），后续升级插件版本时切勿覆盖掉这 3 处 JSDoc 标注，建议同步向作者反馈。

### 新坑 B：Vapor C++ `CDOMThread` `TemplateRenderElementSharedDataFieldTracker::Track` 空指针 `SIGSEGV`

- **现象**：BLE 连接成功、切入 `currentStep = 'wifi'` 瞬间 App 原生崩溃（`signal 11 SIGSEGV`, `CDOMThread`, `TemplateRenderElementSharedDataFieldTracker::Track`）。
- **根因**：同一渲染 flush tick 中，多根 `<template v-for>` 内嵌套 `v-if/v-else` 状态翻转，同时 `v-for` 内联比较（`connectingId === dev.deviceId`）触发的 `createSharedDataSelector` 与父级 `v-if` 卸载发生竞态，C++ 渲染跟踪器访问已释放节点空指针。
- **修复与编码铁律**：
  1. 静态短列表（如 3 步引导条）直接展开为具体 `<view>`，不用多根 `<template v-for>`；
  2. 动态列表统一使用单根 `<view v-for>`，并用 `computed` 预先计算 `isBusy` / `selected` 等布尔字段，避免模板内直接写 `activeId === item.id` 触发 `createSharedDataSelector`；
  3. 避免多层嵌套多根 `<template v-if>` / `<template v-else>`，改用具体 `<view>` 容器包裹。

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
