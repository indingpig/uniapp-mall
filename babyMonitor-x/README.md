# babyMonitor-x

宝宝监护器（Baby Cry Monitor）移动端向 **uni-app x 蒸汽模式（Vapor Mode）** 迁移的并行实验与演进工程。

---

## 1. 定位与仓库关系

本目录与仓库内其他模块平级共存，**不修改原 `../uniapp/` 的稳定代码**，便于随时保留旧版可用 APK，并按阶段渐进迁移：

```text
babycryMonitor/
├── arduino/        # ESP32 固件（共用，无需改动）
├── server/         # Node.js 后端 REST + WebSocket（共用，无需改动）
├── uniapp/         # 旧版传统 uni-app（保持稳定可用，随时可打包）
└── babyMonitor-x/  # 本目录：uni-app x 蒸汽模式迁移工程
```

- **开发期共存**：本工程目前使用独立的开发期测试配置（`__UNI__1942E4D`），可在同一台测试机上与旧版 APK 并排安装、对比启动速度与流畅度；待全量验证稳定后，再切回正式 `appid`（`__UNI__F18597F`）、正式包名与发布签名，验证覆盖升级兼容。
- **零侵入与双轨同步策略**：
  - 迁移期间 `../uniapp/` 原则上进入冻结窗口，**仅修复线上 P0 阻塞问题**，不做非紧急功能与结构重构；
  - 凡 `../uniapp/` 新增 P0 修复，commit 信息统一带 `[sync-x]` 前缀，并登记到文末「待同步旧版 P0 清单」，在 `babyMonitor-x/` 每阶段收尾时逐条核销同步，避免双轨静默分叉。

---

## 2. 技术栈与当前配置

基于当前 `manifest.json` 已启用的核心配置：

- **渲染架构**：`uni-app x` 蒸汽模式（`"vapor": true`、`"vapor-render-target": "bytecode"`、`"styleIsolationVersion": "2"`）
- **脚本语言**：`"vapor-default-script-lang": "ts"`（Vue 3 组合式 API，禁止 Options API 与 Mixin）
- **文件与运行时分工**：
  - 页面与组件：`.uvue` + `<script setup lang="ts">`（跑在 JS 引擎，不可直接调用 `UTSAndroid` 等原生类）
  - API / Hooks / 工具 / 常量：标准 `.ts`（跑在 JS 引擎）
  - 原生插件（`uni_modules/*/utssdk/`）：`.uts`（编译为 Android Kotlin / iOS Swift / HarmonyOS ArkTS，承载全部原生 SDK 与 `UTSAndroid` 调用）
- **样式隔离策略 2.0**：页面默认 `styleIsolation: 'app'`，**自定义组件默认 `isolated`**——组件如需复用 `App.uvue` 引入的全局原子类（`utilities.scss`），必须显式声明顶层 `defineOptions({ styleIsolation: 'app' })`。
- **路由与组件扫描差异**：无 `vite-plugin-uni-pages` 与 `vite-plugin-uni-components`——全部 12 个页面须手工登记进 `pages.json`（移除 `home` 页顶部 `<route>` 块），公共组件建议改造为标准 `easycom` 嵌套目录 `components/AppXxx/AppXxx.uvue` 走默认自动扫描。

---

## 3. 本地开发与真机调试

### 3.1 导入 HBuilderX

- 请直接将 **`babyMonitor-x/` 本目录**作为独立项目导入 HBuilderX，**不要导入外层仓库根目录**，避免与 `../uniapp/` 的项目识别、基座与构建缓存冲突。
- HBuilderX 版本建议 **≥ 5.39**（确保完整支持蒸汽模式与 `<script setup lang="ts">`）。

### 3.2 启动共用后端

在 `../server/` 目录下执行：

```bash
pnpm run dev                 # 默认端口 3001（GET /api/health，WS ws://localhost:3001/ws）
node scripts/fake-device.mjs # 无 ESP32 硬件时模拟设备上报状态
```

### 3.3 运行到 Android 真机

- **Phase 1（无原生插件阶段）**：直接使用 HBuilderX 标准调试基座运行即可。
- **Phase 2 及以后（接入 UTS 插件后）**：需使用 HBuilderX 重新制作 **uni-app x 自定义调试基座**。
- 命令行推送示例（Mac，请替换 `<deviceId>` 为 `adb devices` 查询结果）：

```bash
/Applications/HBuilderX.app/Contents/MacOS/cli launch app-android \
  --project /绝对路径/babyMonitor-x --playground custom --customType local --deviceId <deviceId>
```

### 3.4 质量守卫与工具脚本

本工程不使用 `vite` / `vue-tsc`（`.uvue` 由 HBuilderX 编译器校验），最小质量守卫如下：

```bash
pnpm install              # 仅安装工具链依赖（typescript / tsx / @dcloudio/types / vue 类型），不影响 HBuilderX 构建
pnpm run scan:legacy      # 只读扫描 ../uniapp/src，输出迁移基线（追加 --json 输出逐文件明细）
pnpm test                 # node --test + tsx，运行 tests/**/*.test.ts（支持 tsconfig 的 @/ 别名）
pnpm run type-check       # tsc --noEmit，校验根目录纯 TS 层（api/ constants/ hooks/ utils/）
node scripts/check-uts.mjs [pluginId]  # UTS 插件本地编译自查（需本机 HBuilderX；可传插件 id 或全量）
```

- **本地联调**：复制 `.env.development.example` 为 `.env.development`（已被 `.gitignore` 忽略，勿提交）并填入局域网 server 地址；`pages/home/index.uvue` 顶部会展示 `VITE_WS_URL` 注入结果
- **目录约定**：本工程为 HBuilderX 根目录结构，`api/`、`constants/`、`hooks/`、`utils/`、`types/`、`tests/` 均在项目根目录（无 `src/`），`@/*` 与 HBuilderX 一致映射到项目根 `./`
- `tsconfig.json`：仅覆盖上述根目录的 `.ts` 与 `types/**/*.d.ts`（`main.ts` 入口依赖 `.uvue`/`vue`，交由 HBuilderX 校验）；全局类型由 `types/env.d.ts` 提供 `uni`（`@dcloudio/types`）与 `ImportMetaEnv`（`VITE_API_BASE_URL` / `VITE_WS_URL`）
- lint 方案：`@uni-helper/eslint-config` 当前不解析 `.uvue`，本工程暂不接 ESLint；以 HBuilderX 编译 + `tsc --noEmit`（纯 TS 层）+ 单测作为守卫，Phase 3 样式底座落地后再评估
- UTS 类型壳：已迁入 `types/*.d.ts`（uts-keepalive / uts-wavrec / uts-hms-push / bin-bluetooth；顶层不加 `export`，保持 `declare module` 环境声明），与 `uni_modules` 源码同步维护
- UTS 本地编译 classpath：`libVapor` 不含 okhttp/okio 与 HMS 依赖，本地自查前把**与云基座同版本**的 jar/aar 放进 `.uts-compile-libs/<pluginId>/`（已 gitignore，勿提交）。uni-app x 基座内置依赖（HBuilderX 4.23+）：`com.squareup.okhttp3:okhttp:3.12.12` + `okio:1.15.0`（Java 版，`response.code()` 是方法，不是 Kotlin 属性）；HMS 三个 aar：push/base/opendevice
- 单测基线：已覆盖 `babyEvents`、`monitorSettings`、`wifi.ts#parseWifiQr`、`family.ts` 解析与脱敏、`storage` 空键归一、`server.ts` 环境变量缺省、`firmwarePush.ts` 协议状态机、`convert-rpx`/`check-ucss`/图标资产校验、`qrcode.ts` 矩阵与 PNG 编码，以及 `appModal`/`appSheet`/`mainTab` 控制器与 `easycom` 公共组件结构校验（44 条）

---

## 4. 分阶段迁移路线与进度清单

> 排期原则：**按上限保守排期，以实测替代拍脑袋**。在 **Phase 3 末设 Go/No-Go 里程碑**；进入 Phase 4 后**先单独迁完 `HomeTab` 一页作样板测速**，按真实吞吐速率再重估其余 15 页工期。所有涉及改造数量的基线（`rpx`、`gap`、`sticky`、`flex`、`APP-PLUS`、后代选择器）一律以只读扫描脚本输出为准。

### Phase 0：工程初始化与前置守卫（开 Phase 1 前务必全部关闭）

- [x] 在仓库根目录新建平级目录 `babyMonitor-x/`
- [x] 通过 HBuilderX 初始化 `uni-app x` 蒸汽模式骨架（`vapor: true`、`vapor-default-script-lang: "ts"`、`styleIsolationVersion: "2"`）
- [x] 补齐 `.gitignore`（忽略 `unpackage/`、`.hbuilderx/`、`.hbuilderv/`、`_tmp_*`、`.env*` 本地配置、签名证书 `*.keystore`/`*.jks`/`*.p12`/`*.mobileprovision`、`agconnect-services.json` 与测试音频 `*.wav`/`*.pcm`）
- [x] 明确 `../uniapp/` 冻结窗口，并按第 1 节建立 `[sync-x]` P0 同步核销机制
- [x] 补齐本工程最小质量守卫：`tsconfig.json` / lint 检查方案，以及供外部类型检查用的 UTS 插件类型壳 `types/*.d.ts` 迁移方案
- [x] 规划纯 TS 层最小单测基线（复用 `server/` 同款 `node --test`，覆盖 `babyEvents`、`monitorSettings`、`wifi.ts` 的 `parseWifiQr`、`firmwarePush.ts` 分片/取消状态机、`family.ts` 解析与错误码映射）

### Phase 1：最小闭环 PoC + 底层探针与基线扫描（1～2 晚）

目标：跑通 HTTP + WebSocket 实时状态 + 简化首页，同时把最容易在 Phase 3 返工的 CSS/SCSS/API 不确定性提前在真机验证掉，并生成精确改造基线。

- [x] **编写只读基线扫描脚本**（`scripts/scan-legacy.mjs`，排除注释、区分大小写），输出 `../uniapp/src/` 的精确基线清单：字面 `rpx` 与 `rpx()` 调用、CSS `gap:` / `.gap-*` / `list-row` 与 `nav-back-row` mixin、`.sticky-top` 定义与各页使用、无 `flex-row` 的 `.flex` 与全量 `display: flex`（含 `styles/*.scss`）、`var(--status-bar-height)` 与 `env(safe-area-inset-bottom)`、`#ifdef APP-PLUS`（含组合条件）、后代/兄弟/伪元素选择器
- [x] **前移底层真机探针（PoC 页直接实测）**（2026-12-21 华为 Android 真机自定义基座实测全项通过；`pages/home/index` 已设 `disableScroll: true` 避免双滚动）：
  - `var(--status-bar-height)` + `calc(var(--status-bar-height) + 12px)` 避让生效；`uni.getWindowInfo()` 返回 `statusBarHeight=34px / safeAreaInsets.bottom=0`，与底部 `env(safe-area-inset-bottom)` / `var(--uni-safe-area-inset-bottom)` 双条探针表现一致
  - 根 `uni.scss` 经实测会被 HBuilderX 原样内联至每个子目录 `.uvue` 顶部，已将 `@forward './styles/...'` 修正为 `@use '@/styles/...' as *;`；跨文件 `@use '@/styles/probe.scss'`、`@mixin` 与 `$uni-color-primary` 均生效
  - `getCurrentPages()[0].route` 实测返回 `pages/home/index`（**无前导 `/`**，验证了 `utils/mainTab.ts` 路由归一逻辑的必要性）；条件编译命中 `APP-ANDROID`
  - 本地 `.env.development`（已 gitignore）的 `import.meta.env.VITE_WS_URL` 注入生效
- [x] 平移纯 TS 基础层：`constants/`（`babyStatus.ts`、`ble.ts`、`cache.ts`、`colors.ts`）、`utils/request/*`、`api/*`、`utils/storage.ts`、`server.ts`、`tools.ts`、`babyEvents.ts`、`monitorSettings.ts`、`family.ts`、`debugMode.ts`、`wifi.ts`（并同步落首批纯 TS 单测 23 条）
- [x] 平移时同步替换条件编译宏：`#ifdef APP-PLUS` → `#ifdef APP-ANDROID` / `#ifdef APP`，`H5` 收口为 `WEB`（本阶段平移文件内无 `APP-PLUS`；`wifi.ts` 的 `H5` 已改为 `WEB`）
- [x] 平移 `hooks/useBabyMonitor.ts`（保活与通知先接空桩：`utils/keepalive.ts`、`utils/notify.ts`，Phase 2 替换真实实现）
- [x] 改造 `App.uvue`（使用 `onAppShow` / `onAppHide` / `onLastPageBackPress` 生命周期）
- [ ] 编写简化版 `pages/home/index.uvue`，连接服务端在真机跑通登录、`uni.request` 与 `uni.connectSocket` 实时状态刷新（页面与 `.env.development` 注入已真机就位，待手工输入真实账号联调登录与 WS 流）

### Phase 2：原生能力纯 UTS 化与自定义基座（4～7 晚，核心攻坚）

目标：彻底移除 5+ Runtime（`plus.*`）与 `#ifdef APP-PLUS`，补齐 `manifest.json` 权限与模块，4 个 UTS 插件编译通过并完成核心原生链路真机验证。

- [x] **先补本地 UTS 编译校验脚本**：`scripts/check-uts.mjs` 适配 uni-app x 蒸汽模式（`isX: true` + `getDefaultJar(3)` libVapor classpath + adm-zip 解 aar）；4 个插件本地 kotlinc 均通过；okhttp/okio jar 与 HMS aar 放 `.uts-compile-libs/<pluginId>/` 本地缓存（已 gitignore，勿提交）
- [x] **补齐 `manifest.json` 权限与模块**：
  - 原 `manifest.config.ts` 的 20 条 Android 权限已迁入 `app-android.distribute.permissions`（BLE 扫描/连接、定位、`CAMERA`、`POST_NOTIFICATIONS`、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_CONNECTED_DEVICE`、`RECEIVE_BOOT_COMPLETED`、`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`、`WAKE_LOCK`、`VIBRATE`、`CHANGE_NETWORK_STATE`/`CHANGE_WIFI_STATE`/`ACCESS_*`）
  - `uni.scanCode` 在 uni-app x 为内置实现（camera/MLKit 自动带入），无需 `uni-barcode-scanning` 模块，仅需 `CAMERA` 权限
  - 根目录 `AndroidManifest.xml` 已声明 `uses-feature android.hardware.bluetooth_le` 与 `application android:usesCleartextTraffic="true"`（放行局域网明文 `http/ws`：联调 server、LAN 直推 OTA、采集音频流）
  - 探针页 `pages/home/index.uvue` 已挂 `scanWifiQr` / `getConnectedSsid` 入口，保持 `utils/wifi.ts` 与 `uni.scanCode` 在依赖图内（防自定义基座按引用树摇裁掉扫码能力）
- [x] **Phase 2 下半程业务层接线（本地 type-check / 单测 / check-uts 通过，真机待验）**：
  - `utils/keepalive.ts` / `utils/notify.ts` 替换为真实实现：电池优化查询与申请、厂商自启动页、`moveTaskToBack`、通知权限全轮询状态机、本地哭声通知（复用 `baby_cry_alert_v2` 原生渠道；系统设置引导暂用 `uni.showModal`）
  - 迁入 `utils/hmsPush.ts`、`utils/nativeWavRec.ts`、`utils/saveWav.ts`、`utils/firmwarePush.ts`、`utils/audioData.ts`、`utils/bleEnv.ts`、`hooks/useBLE.ts`、`hooks/useBackToBackground.ts`；新工程不迁 `wavStream.ts`；WEB 端 BLE 暂走 `mock/ble-adapter.ts` 模拟器
  - `App.uvue` 接 `syncHmsPushToken()` 与保活退后台；首页新增 Phase 2 原生能力探针；新增 `tests/firmwarePush.test.ts`（9 条）
- [ ] **Phase 2 真机验收探针页**（`pages/phase2-probe/index.uvue`，已在 `pages.json` 手工注册；首页提供入口）：2026-12-21 已用自定义基座实测通过无硬件副作用项（保活与电池优化查询、通知权限状态机 `state=2`、本地测试通知弹窗、`bin-bluetooth` BLE 扫描启停、`uts-wavrec` 连接态与 `saveWavBase64` 直写 0.5s 测试音 `16044B`）；待接真实 ESP32 硬件复测 BLE 配网写入、长录 WAV 与 LAN OTA 刷写
- [ ] **全量替换条件编译宏**：当前已迁入的业务封装层与 hooks 已改为 `APP-ANDROID` / `APP` / `WEB`，无 `APP-PLUS` / `H5` 宏残留；`useBatteryWhitelistPrompt.ts` 与 Phase 4/5 页面迁移时继续按新宏收口（旧版 `../uniapp/` 冻结不改）
- [x] **清空 `plus.*` 调用并沉入 UTS**（Vapor `.ts`/`.uvue` 不出现 `plus.*` 或直调 `UTSAndroid`，原生调用全部经 `utssdk` 导出并同步 `types/*.d.ts`）：
  - `utils/keepalive.ts`：电池优化白名单、自启跳转、`moveTaskToBack`、通知权限与本地通知全部改走 `uts-keepalive` 导出
  - `utils/notify.ts`：Android 13+ `POST_NOTIFICATIONS` 经 `uts-keepalive` 的全轮询状态机申请；本地通知统一复用 `uts-keepalive` 原生 `NotificationManager`（`baby_cry_alert_v2` 通道），不引入 `uni-push 2.0`
  - `utils/saveWav.ts`：改走 `uts-wavrec.saveWavBase64` 原生直写；WEB 保留浏览器下载
  - `utils/wavStream.ts`：新工程不再迁入，采集统一走 `uts-wavrec` 原生收流写盘
- [ ] **适配 4 个 `uni_modules` UTS 插件**（2026-12-21 本地 `check-uts.mjs` 4/4 通过，HBuilderX 5.39 云端自定义基座 `android_debug_vapor.apk` 打包成功并已在华为真机运行零报错；硬件/长稳项待专项复测）：
  - `uts-keepalive`：将 `dc.squareup.okhttp3.*` 改为标准 `okhttp3.*`；实测 uni-app x 云打包中各 UTS 插件为独立 Gradle 子模块（编译期不自动继承宿主 classpath），需在 `config.json` 显式声明与宿主一致的 `com.squareup.okhttp3:okhttp:3.12.12`（Java 版，`response!.code()` 带括号调用）；补齐 `package.json` 的 `uni-app-x` 声明；保留 Service/Receiver 显式引用防 tree-shake；`:keepalive` 独立进程已改为 Service 缓存 ApplicationContext + 透传 `this` 落盘（WS 回调不再依赖 `UTSAndroid.getAppContext()`）；真机已验状态查询、电池优化查询、通知权限状态机（`state=2`）与本地哭声通知弹框，息屏 30 分钟长稳保活待测
  - `uts-wavrec`：将 `dc.squareup.okhttp3.*` / `dc.squareup.okio.ByteString` 改为 `okhttp3.*` / `okio.ByteString`，并在 `config.json` 显式声明 `com.squareup.okhttp3:okhttp:3.12.12` 与 `com.squareup.okio:okio:1.15.0`；补齐 `uni-app-x` 声明；真机已验 `nativeWavRecAvailable=是`、连接态读取与 `saveWavBase64` 写入 `16044B` 测试音，真实音频流长录待接板子复测
  - `uts-hms-push`：补齐 `uni-app-x` 声明；业务层 `utils/hmsPush.ts` 已迁入并在 `App.uvue` 冷启接 `syncHmsPushToken()`；云基座编入且华为真机冷启无报错（本插件通过 `AndroidManifest.xml` 的 `<meta-data android:name="com.huawei.hms.client.appid">` 注入公开 AppID，**不依赖 `agconnect-services.json`**）。**注意**：AGC 强绑定 `AppID + 包名 + 签名 SHA-256`，真实 Token 上报与离线收推后置至 Phase 6 切回正式包名与签名后验证
  - `bin-bluetooth`：核对插件市场最新蒸汽模式兼容版本（当前 `package.json` 已声明 `uni-app-x`），`hooks/useBLE.ts` / `utils/bleEnv.ts` 已迁入（WEB 暂走 `mock/ble-adapter.ts` 模拟器）；真机已验 BLE 扫描启停无异常，完整配网连接/订阅链路待接 ESP32 复测
- [ ] **扩展与权限/二进制网络 API 核对**：
  - `utils/notify.ts` / `pairing`：真机验收 `uni.getAppAuthorizeSetting` 与 `uni.openAppAuthorizeSetting`（`notify.ts` 已迁入并通过真机通知权与本地通知检查，设置页跳转待复测）
  - `utils/wifi.ts`：`uni.getConnectedWifi` 按需引入 `uni-wifi`（或静默降级留空）；真机实测 `uni.scanCode` 扫 Wi-Fi 二维码（摇树已确认打入 `uni-scanCode` 模块）
  - `utils/firmwarePush.ts`（局域网直推 OTA）：协议状态机已由 `tests/firmwarePush.test.ts` 本地 mock 覆盖（probe/Range 分段/32KB 分片/取消与失败 abort）；真机实测 `uni.request` 双向 `ArrayBuffer` 待接 ESP32 复测
- [ ] 制作 uni-app x 自定义调试基座，真机实测 **BLE 配网、保活+息屏 WS 通知、WAV 录制、LAN OTA 二进制收发** 4 条核心链路（自定义调试基座 `android_debug_vapor.apk` 已于 2026-12-21 云端打包并真机验过无硬件项；4 条含硬件/长稳闭环待接 ESP32 实测）

### Phase 3：样式底座、视觉资产、6 个公共组件与 Go/No-Go 探针（5～7 晚）

目标：按 Phase 1 探针结果与基线清单建好 UCSS 底座和自动化转换脚本，迁完 6 个公共组件，完成 Go/No-Go 里程碑评审。

- [x] **编写批量转换脚本**（基于 Phase 1 精确基线）：
  - `scripts/convert-rpx.mjs`（`pnpm run convert:rpx`）：批量将字面 `rpx` 与 `rpx($px)` 按设计稿 390px 逻辑宽（`750rpx = 390px`）换算为 `px`，保护注释/`url()`/`@function`，实测 dry-run 精确命中旧工程全部 385 处 `rpx()` 与 778 处字面 `rpx`（0 漏报）
  - `scripts/check-ucss.mjs`（`pnpm run check:ucss`）：静态扫描校验残留 `#ifdef APP-PLUS`/`H5`、`rpx`、`gap`/`.gap-*`、未配 `flex-direction` 的 `display: flex`、后代/兄弟/伪元素/结构伪类选择器、多字体栈、`position: sticky` 与 `plus.*`/`UTSAndroid`
- [x] **图标与静态 SVG 改造**：
  - 38 个单色交互图标（`scripts/gen-iconfont.mjs`，`pnpm run gen:iconfont`）：沿用 `baby-monitor.json` 原 34 个码点并补齐 `error` / `radar-f1` / `radar-f3` / `radar-off` 共 38 字形；修复旧管线弧线中心偏移与 TrueType 三次曲线失真，支持按 SVG `viewBox` 居中、反白镂空（`error` 感叹号）与 `[DESCENT=-150, ASCENT=850]` 垂直居中；产出 `/static/fonts/baby-monitor.ttf`、`constants/iconGlyphs.ts`，已在 `App.uvue` 注册 `@font-face` 并封装 `components/AppIcon/AppIcon.uvue`（`easycom` 嵌套目录 + `defineOptions({ styleIsolation: 'app' })`）
  - 10 个静态 `.svg` 插画（`scripts/gen-illustrations.mjs`，`pnpm run gen:illustrations`）：从 `../uniapp/src/static/icons/` 批量栅格化为 3x 高清 PNG（6 张大脸 `312×312`、`ic-monitor-wave` `256×256`、3 张雷达帧 `112×112`，共 59.3 KB）至 `static/icons/*.png`，并同步更新 `constants/babyStatus.ts` `STATUS_META` 路径为 `.png`
- [x] **UCSS 样式体系重构**（已通过 `check:ucss` 零违规 + Dart Sass 全量编译校验）：
  - 统一尺寸单位为 `px` / `%`（设计稿 390px 逻辑宽，间距 1 单位 = 4px），彻底清除全部 `rpx` 与 `rpx()`，`$font-family-base` 收敛为单字体 `sans-serif`
  - 原 6 个零输出 SCSS 模块（`styles/uni.scss`、`page-layout.scss`、`state.scss`、`list-item.scss`、`section.scss`、`patterns.scss`）经根目录 `uni.scss` 使用 `@use '@/styles/...' as *;` 统一自动注入（HBuilderX 5.39 实测原样内联注入子目录 `.uvue`，相对路径与 `@forward` 均失效），保留 `$uni-*` 兼容变量且实测零顶层 CSS 输出；全局原子类 `styles/utilities.scss` 在 `App.uvue` 经 `@use` 引入一次
  - 适配 UCSS 默认 `flex-direction: column`：`utilities.scss` 的 `.flex` 显式声明 `flex-direction: row` 并置于 `.flex-col` 之前；所有 mixin / 组件显式 `display: flex` 均同块写明 `flex-direction`
  - 清理全部 Flex `gap` / `.gap-*`，新增 `@include list-divider` / `@include list-row-border-top` / `@include fixed-header` 替代旧 `& + &::after`、`:not(:first-child)` 与 `.sticky-top`
  - 清理 `display: grid` / `block` / `inline`、通配符 `*` 与伪元素重置，移除已废弃的 CSS `lines`（新增 `check:ucss` 规则 `no-css-lines`）；单行省略用 `.truncate` / `@mixin ellipsis-line`（`white-space: nowrap` + `text-overflow: ellipsis`），多行省略统一用 `<text :max-lines="N" class="text-ellipsis">`
- [x] **迁移 6 个公共组件与 `easycom` 目录重构**（全部落盘 `components/<Name>/<Name>.uvue` 并顶层声明 `defineOptions({ styleIsolation: 'app' })`）：
  - `AppIcon`、`AppField`（切 `<AppIcon>`、固定 82px 节距、零 `gap`）、`AppSwitch`（拆掉 `.switch--on .switch__knob` 后代选择器）
  - `AppButton`：改 `<view>` + 显式 `<AppIcon>` / loading 环 / `<text>` 结构（支持 `text` / `icon` / `loading` props 与默认 slot，禁用/加载态统一拦截点击）
  - `AppModal`（+ `utils/appModal.ts`）、`AppSheet`（+ `utils/appSheet.ts`）：移除组件内 `onHide` 依赖（改由宿主页面 `onHide` 与 `utils/mainTab.ts` 切 Tab 统一收口），拆掉 `:not(:first-child)`；`utils/notify.ts` 系统设置引导已切换走 `showAppModal`
  - `CustomTabBar`（+ `utils/mainTab.ts`）：拆掉全部后代选择器、图标切双层 `<AppIcon>`，保留 `left`/`right` 水滴动画并提供 `fallbackTransform` 降级开关；`utils/mainTab.ts` 同步归一 `getCurrentPages().route` 前导 `/`
- [x] **Go/No-Go 里程碑评审（2026-12-21 结论：GO，零遗留项）**：在华为 Android 真机（EMUI）+ 自定义调试基座实测 `pages/phase3-probe/index.uvue`，全程 0 崩溃 / 0 JS 报错 / 0 编译警告——全部 7 个公共组件（`AppIcon` 含 `error` 镂空感叹号、`AppButton`、`AppSwitch`、`AppField`、`AppModal` 确认/输入、`AppSheet` 遮罩覆盖 TabBar、`CustomTabBar`）、PNG 插画/空态图、4 面板 `display: flex/none` 切换与状态保持、以及 `left/right` 水滴和 `transform` 降级双动效均验证通过；真机暴露的两项问题已当场收口并二次真机复验通过：
  - 已将废弃的 CSS `lines: N` 替换为 `<text :max-lines="N">` + `.text-ellipsis` / `.truncate`（`white-space: nowrap`），`check:ucss` 已新增 `no-css-lines` 守卫，实测单/双行省略号生效且编译告警归零
  - `AppModal` 输入框已设 `:adjust-position="false"` 并在关闭时主动调用 `uni.hideKeyboard()`，`AppField` 已暴露 `adjustPosition` prop，实测输入弹框弹起/关闭不再顶飞顶部导航栏且软键盘立即收起

### Phase 4：样板测速与主 Tab + 认证链路迁移（先测速再定总排期）

> **注意**：uni-app x 无 `vite-plugin-uni-pages`，Phase 4～5 涉及的 **12 个页面需逐一手工登记进 `pages.json`**（并删除 `home` 页顶部 `<route>` 块）。

- [x] **Step 4a：单页样板测速（2026-12-21 完成，单晚 1 轮落地 + 真机首轮验证通过）**
  - 完成 `pages/home/index.uvue`（主 Tab 单页容器壳 + 双向交叉转场 + 返回退后台拦截 + `onShow` 驱动 `checkBatteryWhitelistPrompt` 与 `onHide` 统一收口 `AppModal`/`AppSheet`；原探针页保留至 `pages/poc-probe/index.uvue`）
  - 完成 **`views/tabs/HomeTab.uvue`**（完整三分支视图：未登录首屏 / 首次空态 / 正常与离线仪表盘 + 加入家庭双弹框，17 枚图标切 `<AppIcon>`、静态插画切 `.png`、零 `rpx`/`gap`/后代选择器），并迁入 `hooks/useBatteryWhitelistPrompt.ts` 与 `hooks/useCapsuleGap.ts`
  - **真机验收与工期校准**：华为真机已验收未登录首屏、手动加入码弹框（快捷称呼高亮、红底校验提示、取消收口）与编译零告警；真机日志抓到旧自定义基座未打入 `uni-clipboard`（`detectClipboardCode` 已加 `try/catch` 静默降级，待 Step 4b/Phase 5 新 API 汇总后统一重打一次自定义基座）；**样板速率验证极快**（单页 1,812 行最复杂视图一次通过 `check:ucss` 零违规与蒸汽模式零警告编译），后续 Step 4b（`login`/`register`/`account` + 3 个 Tab）与 Phase 5 可按该模板直接提速推进
- [x] **Step 4b：其余主 Tab 与认证链路（2026-12-21 全部完成）**
  - [x] `pages/login/index.uvue`、`pages/register/index.uvue`、`pages/account/index.uvue`（2026-12-21 已迁移并登记进 `pages.json`，华为真机实测登录页五态/固定节距报错/忘记密码弹框与注册页 5 字段布局零报错通过）
  - [x] 其余 3 个 Tab 视图全部迁入并接入 `pages/home/index.uvue` 主壳（均声明顶层 `defineOptions({ styleIsolation: 'app' })`，通过 `check:ucss` 零违规与 HBuilderX 5.39 零警告差量编译）：
    - `views/tabs/HistoryTab.uvue`（时间线滚动区升级为原生 `<list-view>` + `<list-item>`）
    - `views/tabs/StatsTab.uvue`（固定顶栏 + `<scroll-view>`，拆清后代/兄弟选择器）
    - `views/tabs/SettingsTab.uvue`（显式行分割线、`online-badge` 显式 `<text>`、开发者选项内挂 3 个探针页入口）

### Phase 5：硬件、家庭共享与开发者二级页迁移（按 Step 4a 实测速率排期）

- [x] `pages/family-join-success/index.uvue`（2026-12-21 已迁移并登记 `pages.json`）
- [x] `pages/family-share/index.uvue`（2026-12-21 已迁移：零依赖纯 TS ISO/IEC 18004 二维码编码与 1-bit PNG Data URI 渲染 `utils/qrcode.ts` 替代 `uqrcodejs` + 旧版 Canvas，v1–v10 与 `uqrcodejs` 位级 0 差异；相册保存改用 PNG 落盘 + `uni.saveImageToPhotosAlbum` 降级兜底，华为真机已实测二维码直显与倒计时/刷新零报错）
- [x] `pages/background-guard/index.uvue`、`pages/device-detail/index.uvue`（2026-12-21 已迁移并登记 `pages.json`，华为真机实测两页布局、`AppSwitch`、原生壳 WS 实时连接「在线」状态与页面返回均零报错通过）
- [x] `pages/firmware/index.uvue`（2026-12-24 已迁移并登记 `pages.json`：完整 7 态固件管理 + 局域网直推 OTA 与公网回退 + 升级确认弹框；待接手机与 ESP32 后在 Phase 6 实测 LAN 直推完整刷写翻槽）
- [x] `pages/pairing/index.uvue`（2026-12-24 已迁移并登记 `pages.json`：完整 8 态蓝牙配网机 + 自写加载行替换 `<uni-load-more>` 彻底移除 `@dcloudio/uni-ui` + 雷达三帧 PNG 动画 + 扫码填 Wi-Fi；待接手机与 ESP32 后在 Phase 6 实测真机配网）
- [x] `pages/ble-test/index.uvue`、`pages/collect/index.uvue`（2026-12-24 已迁移并登记 `pages.json`：日志区升级为原生 `<list-view>` + `<list-item>`，采集页优先走 `uts-wavrec` 原生直录并保留 JS socket 内存累积回退，移除已退役的 `wavStream.ts`；待接手机与 ESP32 后在 Phase 6 实测 `uts-wavrec` 长录不丢样）

### Phase 6：全量回归、覆盖升级与多端探索（3～4 晚）

- [ ] Android 真机核心页视觉截屏对比（状态栏避让、底部安全区、圆角、阴影、字体图标、TabBar 动效）
- [ ] 切回正式 `appid`（`__UNI__F18597F`）、正式包名与正式发布签名：
  - **覆盖安装旧版 APK**：验证 `uni.getStorageSync` 沙盒数据保留与复杂 JSON 对象反序列化兼容（若异常须优雅降级重登，不得白屏）
  - **HMS Push 终验**：在正式包名 + 注册签名下真机验证冷启取 Token 上报与强杀后离线收推
- [ ] 后台保活长稳测试（华为/EMUI 与常规 Android 息屏、切后台 30 分钟+、重启自启）
- [ ] 核销「待同步旧版 P0 清单」全部条目
- [ ] （可选）探索编译 HarmonyOS NEXT 或微信小程序验证多端一致性

---

## 5. uni-app x 蒸汽模式编码约定与避坑速查

> **真机踩坑深度复盘与多方案对照**：详见 [docs/vapor-pitfalls.md](./docs/vapor-pitfalls.md)（完整记录已登录冷启动 `SIGABRT` 闪退、切 Tab 空白页与抖动、状态图标映射、软键盘避让、自定义基座模块裁剪等 7 类实战案例与排障三板斧）。

1. **只用组合式 API**：统一 `<script setup lang="ts">`，不使用 Options API、Mixin 与动态 `import()`。
2. **条件编译宏升级**：App 端一律用 `#ifdef APP` / `#ifdef APP-ANDROID` / `#ifdef APP-IOS` / `#ifdef APP-HARMONY`，Web 端推荐 `#ifdef WEB`；**禁止继续使用 `#ifdef APP-PLUS`**（uni-app x 下会被裁掉）。
3. **JS 与 UTS 边界清晰**：蒸汽模式 `lang="ts"` 页面和工具文件运行在 JS 引擎，**不可直接调用 `UTSAndroid` 等原生类**；所有原生 API、系统权限申请、后台服务与文件直写一律封装在 `uni_modules/*/utssdk/` 导出，并同步维护 `types/*.d.ts`。
4. **App 与组件生命周期差异**：
   - `App.uvue` 中前后台监听为 `onAppShow` / `onAppHide`（而非传统 `onShow` / `onHide`），返回键退出拦截可使用 `onLastPageBackPress`。
   - 页面级生命周期（`onShow` / `onHide`）不要写在普通子组件里（如 `AppModal`、`AppSheet`、`HomeTab`），统一由宿主页面转发或监听响应式 `visible`。
5. **UCSS 布局铁律**：
   - **默认全 Flex 且主轴为 `column`**：横向排列必须显式写 `flex-direction: row`（`utilities.scss` 的 `.flex` 显式补 `row`，scoped `display: flex` 逐处检查）；
   - **不支持 `rpx`、不支持 Flex `gap`**：统一用 `px` / `%`，子元素间距改用 `margin`；
   - 不支持 `grid`、`block`、`inline` 布局；吸顶顶栏改用「根容器 `flex-direction: column; height: 100%` + 固定顶栏 + `flex: 1` 滚动区」或原生 `<sticky-header>`。
6. **样式隔离 2.0**：`styleIsolationVersion: "2"` 下组件默认 `isolated`，需要使用全局原子类（`utilities.scss`）的组件必须显式声明顶层 `defineOptions({ styleIsolation: 'app' })`。
7. **文本与选择器收敛**：
   - 所有文本均须放在 `<text>` 内，并在 `<text>` 上显式声明 `color`、`font-size`、`font-family`（不依赖父级 `<view>` 继承）；5.39 蒸汽模式已废弃 CSS `lines`，多行省略统一在 `<text>` 上写 `:max-lines="N"` 搭配 `.text-ellipsis`，单行用 `.truncate` + `:max-lines="1"`；
   - App 端 `font-family` 不支持逗号分隔的多字体回退列表，仅支持单字体名；图标字体放 `/static/fonts/*.ttf` 并用 Unicode 直显；
   - App 端仅支持单类选择器，**不支持后代选择器（`.a .b`）、伪元素（`::before`/`::after`）与兄弟/结构伪类（`& + &`、`:not(:first-child)`）**，状态切换一律直接绑类到目标元素，点击态用 `hover-class`，列表分割线改用条件类或显式分割线 `<view>`。
8. **OkHttp 与独立进程注意**：
   - uni-app x Android 基座内置标准 `com.squareup.okhttp3:okhttp:3.12.12`（Java 版，传递依赖 `okio:1.15.0`；直接 `import ... from 'okhttp3.*'` / `'okio.*'`），不再使用传统基座的 `dc.squareup.*`，且**切勿**在插件 `config.json` 中重复引入冲突版本；本地 `.uts-compile-libs` 必须放同版本 jar，否则 `response.code()`/`code` 差异会造成本地假绿、云端编译失败；
   - `:keepalive` 独立进程中的 Service/Receiver 优先直接透传自身的 `this` / `context`，不假设冷启子进程下 `UTSAndroid.getAppContext()` 必然非空。
9. **UTS 语法注意**：异常捕获一律写 `catch (e) {}`（禁止省略变量）；蒸汽模式 UTS 插件中不依赖 `getApp().globalData`。
10. **根 `uni.scss` 注入与软键盘避让（2026-12-21 真机实证）**：
    - HBuilderX 5.39 会把根目录 `uni.scss` 原样内联拼接到每个 `.uvue` 的 `<style lang="scss">` 顶部，因此内部引入 `styles/*.scss` **必须使用 `@use '@/styles/...' as *;`**（写 `./styles/...` 会在子目录页面报错，写 `@forward` 不会把变量/mixin 暴露到当前页面作用域）；
    - uni-app x 不再支持旧版 `app-plus.softinputMode`；自定义固定顶栏页面若需避免键盘把顶栏顶进状态栏，可在 `<input>` / `<AppField>` 上使用 `:adjust-position="false"` 配合滚动避让；关闭带输入框的全局弹层（`AppModal`）时须主动调用 `uni.hideKeyboard()`；
    - 蒸汽字节码运行时 `normalizeSharedDataStyle` 不接受 `undefined` / `null`（会直接对空值调 `Object.keys` 导致组件渲染中断并触发 `CDOMThread` `SIGABRT` 闪退），所有动态 `:style` 绑定无样式时必须返回空对象 `{}`（已由 `check:ucss` 的 `no-nullable-style` 规则静态守卫）。

---

## 6. 待同步旧版 P0 修复清单（`[sync-x]`）

迁移期间若 `../uniapp/` 有线上 P0 紧急修复，在此登记并在 `babyMonitor-x/` 对应阶段收尾时核销：

| 日期 | `uniapp` Commit | 变更摘要 | 同步状态 |
| --- | --- | --- | --- |
| — | — | 暂无 | — |

---

## 7. 安全约束

遵循仓库根 [AGENTS.md](../AGENTS.md) 安全规范：

- **严禁提交**真实服务器内网/公网地址、签名证书（`.keystore`/`.jks`/`.p12`/`.mobileprovision`/`.pem`/`.key`）、`agconnect-services.json`、真实 Wi-Fi/账号凭据、私钥或测试音频数据（`.wav`/`.pcm`）。
- 本地联调环境变量仅放在被 `.gitignore` 忽略的 `.env*.local` 或 `.env.development` 中；提交前务必检查 `git status`、`git diff` 并执行敏感信息扫描。
