# babyMonitor-x

宝宝监护器（Baby Cry Monitor）移动端向 **uni-app x 蒸汽模式（Vapor Mode）** 迁移的并行实验与演进工程。

---

## 1. 定位与仓库关系

本目录与仓库内其他模块平级共存，**不修改原 `../uniapp/` 的稳定代码**，便于随时保留旧版可用 APK，并按阶段渐进迁移：

```text
uniapp-mall/
├── arduino/        # ESP32 固件（共用，无需改动）
├── server/         # Node.js 后端 REST + WebSocket（共用，无需改动）
├── uniapp/         # 旧版传统 uni-app（保持稳定可用，随时可打包）
└── babyMonitor-x/  # 本目录：uni-app x 蒸汽模式迁移工程
```

- **开发期共存**：本工程目前使用独立的开发期测试配置，可在同一台测试机上与旧版 APK 并排安装、对比启动速度与流畅度；待全量验证稳定后，再切回正式包名与发布签名。
- **零侵入策略**：原 `uniapp/src/` 中的纯 TS 业务代码、接口层、Hooks 与 UTS 插件按阶段复制并适配至本目录。

---

## 2. 技术栈与当前配置

基于当前 `manifest.json` 已启用的核心配置：

- **渲染架构**：`uni-app x` 蒸汽模式（`"vapor": true`、`"vapor-render-target": "bytecode"`、`"styleIsolationVersion": "2"`）
- **脚本语言**：`"vapor-default-script-lang": "ts"`（Vue 3 组合式 API，禁止 Options API 与 Mixin）
- **文件分工**：
  - 页面与组件：`.uvue` + `<script setup lang="ts">`
  - API / Hooks / 工具 / 常量：标准 `.ts`
  - 原生插件（`uni_modules/`）：`.uts`（编译为 Android Kotlin / iOS Swift / HarmonyOS ArkTS）

---

## 3. 本地开发与真机调试

### 3.1 导入 HBuilderX

- 请直接将 **`babyMonitor-x/` 本目录**作为独立项目导入 HBuilderX，**不要导入外层仓库根目录**，避免与 `../uniapp/` 的项目识别、基座与构建缓存冲突。
- HBuilderX 版本建议 **≥ 5.41**（确保完整支持蒸汽模式与 `<script setup lang="ts">`）。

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

---

## 4. 分阶段迁移路线与进度清单

### Phase 0：工程初始化（已完成）

- [x] 在仓库根目录新建平级目录 `babyMonitor-x/`
- [x] 通过 HBuilderX 初始化 `uni-app x` 蒸汽模式骨架（`vapor: true`、`vapor-default-script-lang: "ts"`、`styleIsolationVersion: "2"`）
- [x] 核对 `.gitignore` 已忽略 `unpackage/`、`.hbuilderx/`、`.hbuilderv/`
- [ ] 如需补全本地忽略规则（如 `_tmp_*`、本地签名证书 `*.keystore` / `*.jks` / `*.p12`），同步补充到 `.gitignore`

### Phase 1：最小闭环 PoC（1～2 晚）

目标：跑通 HTTP + WebSocket 实时状态 + 简化首页，验证蒸汽模式真机体感。

- [ ] 平移纯 TS 基础层：`constants/`（`babyStatus.ts`、`ble.ts`、`cache.ts`、`colors.ts`）、`utils/request/*`、`api/*`、`utils/storage.ts`、`server.ts`、`tools.ts`、`babyEvents.ts`、`monitorSettings.ts`
- [ ] 平移 `hooks/useBabyMonitor.ts`（保活相关调用先接空桩）
- [ ] 改造 `App.uvue`（注意 `onAppShow` / `onAppHide` / `onLastPageBackPress` 生命周期）
- [ ] 编写简化版 `pages/home/index.uvue`，连接 `../server` 在真机跑通登录与 WS 实时状态刷新

### Phase 2：原生能力纯 UTS 化与自定义基座（3～5 晚，核心攻坚）

目标：彻底移除 5+ Runtime（`plus.*`），4 个 UTS 插件全部在 uni-app x 自定义基座上真机验证通过。

- [ ] **清空 4 个文件中的 `plus.*` 调用并沉入 UTS**：
  - `utils/keepalive.ts`：将 `PowerManager` / `Intent` / `Settings` / `Uri` / `Build`（电池优化白名单、自启跳转、退后台）迁入 `uts-keepalive`
  - `utils/notify.ts`：通知权限改走 `UTSAndroid.requestSystemPermission`；本地哭声通知评估统一复用 `uts-keepalive` 的原生 `NotificationManager` 通道（或接入 `uni-push 2.0`）
  - `utils/saveWav.ts`：移除 `plus.android` / `plus.io`，原生直写迁入 `uts-wavrec`
  - `utils/wavStream.ts`：废弃旧 JS 桥流式写路，统一走 `uts-wavrec` 原生收流写盘
- [ ] **适配 4 个 `uni_modules` UTS 插件**：
  - `uts-keepalive`：将 `dc.squareup.okhttp3.*` 改为标准 `okhttp3.*`；补齐 `package.json` 的 `uni-app-x` 平台声明；保留 Service/Receiver 显式引用防 tree-shake
  - `uts-wavrec`：将 `dc.squareup.okhttp3.*` / `dc.squareup.okio.ByteString` 改为 `okhttp3.*` / `okio.ByteString`；补齐 `uni-app-x` 声明
  - `uts-hms-push`：核对 `agconnect-services.json`（仅本地留存，严禁提交）注入路径与 Token 冷启上报
  - `bin-bluetooth`：核对插件市场最新蒸汽模式版本并实测 `hooks/useBLE.ts` 扫描/连接
- [ ] **扩展 API 核对**：`utils/wifi.ts` 中 `uni.getConnectedWifi` 需按需引入 `uni-wifi` 扩展插件（或静默降级留空）
- [ ] 制作 uni-app x 自定义调试基座，真机实测 BLE、保活+息屏 WS 通知、WAV 录制、HMS 推送 4 条链路

### Phase 3：样式底座、视觉资产与 6 个公共组件（2～3 晚）

- [ ] **图标与静态 SVG 改造**：
  - 38 个单色交互图标（原 `utils/icons.ts` 的 base64 SVG）：复用 `../uniapp/scripts/gen-iconfont.mjs` 补齐字形到 `static/fonts/baby-monitor.ttf`，封装 `<AppIcon>` 组件用 `<text>` + `@font-face` unicode 直显
  - 10 个静态 `.svg` 插画（`face-*.svg` × 6、`ic-radar*.svg` × 3、`ic-monitor-wave.svg` × 1）：批量栅格化为 3x 高清 PNG / WebP
- [ ] **UCSS 样式体系重构**：
  - 统一尺寸单位（推荐将原 `rpx($px)` 函数改造为直接输出 `$px * 1px`，与设计稿 390px 逻辑宽对齐）
  - 清理 `display: grid` / `block` / `inline`、伪类/伪元素、兄弟选择器分割线与 `position: sticky`
- [ ] **迁移 6 个公共组件与弹层工具**：`AppIcon`（新）、`AppButton`、`AppField`、`AppSwitch`、`AppModal`（+ `appModal.ts`）、`AppSheet`（+ `appSheet.ts`）、`CustomTabBar`

### Phase 4：主 Tab 与认证链路迁移（4～6 晚）

- [ ] `pages/login/index.uvue`、`pages/register/index.uvue`、`pages/account/index.uvue`
- [ ] `pages/home/index.uvue`（主 Tab 容器 + 返回退后台拦截）
- [ ] 4 个 Tab 视图：`HistoryTab`（`<scroll-view>` 升级为 `<list-view>`）、`SettingsTab`、`StatsTab`、`HomeTab`

### Phase 5：硬件、家庭共享与开发者二级页迁移（4～6 晚）

- [ ] `pages/family-join-success/index.uvue`、`pages/family-share/index.uvue`（替换 `uqrcodejs` + 旧版 Canvas API 为 uni-app x Canvas / 二维码组件）
- [ ] `pages/background-guard/index.uvue`、`pages/device-detail/index.uvue`、`pages/firmware/index.uvue`
- [ ] `pages/pairing/index.uvue`（自写加载行替换全仓唯一的 `<uni-load-more>`，彻底移除 `@dcloudio/uni-ui`）
- [ ] `pages/ble-test/index.uvue`、`pages/collect/index.uvue`（日志区可升级为 `<list-view>`）

### Phase 6：全量回归与多端探索（2～3 晚）

- [ ] Android 真机核心页视觉截屏对比（状态栏避让、底部安全区、圆角、阴影、图标）
- [ ] 后台保活长稳测试（息屏、切后台 30 分钟+、重启自启）
- [ ] 切换正式包名与签名，验证覆盖升级与本地存储兼容
- [ ] （可选）探索编译 HarmonyOS NEXT 或微信小程序验证多端一致性

---

## 5. uni-app x 蒸汽模式编码约定与避坑速查

1. **只用组合式 API**：统一 `<script setup lang="ts">`，不使用 Options API、Mixin 与动态 `import()`。
2. **App 生命周期钩子变化**：`App.uvue` 中前后台监听为 `onAppShow` / `onAppHide`（而非传统 `onShow` / `onHide`），返回键退出拦截可使用 `onLastPageBackPress`。
3. **布局全 Flex**：UCSS 不支持 `grid`、`block`、`inline` 布局；吸顶顶栏推荐改用「根容器 `flex-direction: column; height: 100%` + 固定顶栏 + `flex: 1` 滚动区」或原生 `<sticky-header>`。
4. **文本必须包 `<text>` 且无样式继承**：所有文本均须放在 `<text>` 内，并在 `<text>` 上显式声明 `color`、`font-size`、`font-family`（不依赖父级 `<view>` 继承）。
5. **字体与选择器收敛**：
   - App 端 `font-family` 不支持逗号分隔的多字体回退列表，仅支持单字体名；
   - 不支持伪元素（`::before`/`::after`）与复杂组合选择器，点击态用 `hover-class`，列表分割线改用条件类或显式分割线 `<view>`。
6. **OkHttp 命名空间差异**：uni-app x Android 基座内置标准 `com.squareup.okhttp3`（直接 `import ... from 'okhttp3.*'` / `'okio.*'`），不再使用传统基座的 `dc.squareup.*`，且切勿在插件 `config.json` 中重复引入冲突版本。
7. **UTS 语法注意**：异常捕获一律写 `catch (e) {}`（禁止省略变量）；蒸汽模式 UTS 插件中不依赖 `getApp().globalData`。

---

## 6. 安全约束

遵循仓库根 [AGENTS.md](../AGENTS.md) 安全规范：

- **严禁提交**真实服务器内网/公网地址、签名证书（`.keystore`/`.jks`/`.p12`/`.mobileprovision`）、`agconnect-services.json`、真实 Wi-Fi/账号凭据、私钥或测试音频数据。
- 本地联调环境变量仅放在被 `.gitignore` 忽略的 `.env*.local` 中；提交前务必检查 `git status`、`git diff` 并执行敏感信息扫描。
