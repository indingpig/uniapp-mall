# 方案：宝宝监护器「原生壳 WebSocket 秒级推送」升级计划

> 日期：2026-12-02
> 核心目标：面向**白天午睡家庭看护**场景，100% 使用**自家 App** 实现 **1 秒内哭声实时提醒**，彻底替代当前的 30 秒壳轮询与 90 秒心跳等待，**无需依赖 ntfy / 微信等任何第三方 App**。

---

## 1. 现状痛点与改造思路

### 1.1 为什么现有方案不够用
- **JS 层 WebSocket 脆弱**：退后台、切去刷别的 App 或锁屏后，WebView / JS 线程容易被系统冻结，实时连接中断。
- **壳轮询太慢且会漏**：当前 `uts-keepalive` 的兜底机制必须等 JS 心跳超时 **90 秒**才介入，之后按 **30 秒周期**轮询 `/api/baby/status`——宝宝短暂哭闹（15~25s）直接漏报，长哭也要延迟半分钟以上。
- **双通道割裂**：JS 侧通知（`notify.ts`）与原生壳通知（`uts-keepalive`）各管一段，节流、渠道、文案与状态切换容易产生真空窗。

### 1.2 核心架构升级：原生前台服务直连 WebSocket（单一通知源）

把实时监听和系统告警**彻底下沉到已经验证通过的 `KeepAliveService`（Android 原生前台服务）**，复用基座内置的 `dc.squareup.okhttp3`：

```mermaid
flowchart LR
    ESP["ESP32 监护器"] -->|"audio / inference"| Server["Node.js Server (/ws)"]
    Server -->|"mode=alert 精简通道\n只推 statusChange / deviceSettings / init"| NativeWS["Android KeepAliveService\n(原生 OkHttp WebSocket)"]
    Server -->|"完整通道 (含 volume)"| AppUI["App 前端页面\n(useBabyMonitor · 仅负责 UI)"]
    NativeWS -->|"1 秒内触发"| Alert["高优先级原生通知\n(横幅 + 长震动 + 清晰铃声)"]
    AppUI -.->|"前后台状态 & 调试开关同步"| NativeWS
```

**关键收益**：
1. **秒级到达**：哭声从产生到手机响铃 **< 1 秒**，彻底消灭 30s 轮询与 90s 等待窗口。
2. **极低耗电**：服务端新增 `?mode=alert` 参数，**不向原生壳推送每秒 2 次的 `volume` 波形帧**，只推 `init` / `statusChange` / `deviceSettings` / `familyChanged` 与心跳。
3. **100% 自家 App 闭环**：锁屏、切去刷抖音/微信、甚至手机重启后（`BOOT_COMPLETED`），原生服务自动连上服务器；点开通知直达自家监护页面。
4. **零双响**：Android 保活运行时，通知统一由原生层负责；JS 层 `notify.ts` 自动让权（保活关闭或非 Android 端时自动回退原有 JS 通知逻辑）。

---

## 2. Phase 1 详细实施设计（立刻可落地，无需厂商审核）

### 2.1 服务端轻量化改动（`server/`，向后兼容）

#### 修改 `server/src/ws/handler.js`
1. **支持 `?mode=alert` 精简告警连接**：
   - 在 `upgrade` / `connection` 时读取 `url.searchParams.get('mode') === 'alert'`，标记 `ws.alertOnly = true`。
   - `broadcastToApps` 广播 `volume` / `inference` / `listenState` 高频帧时跳过 `ws.alertOnly === true` 的连接，仅向其推送 `init`、`statusChange`、`deviceSettings`、`familyChanged`。
   - `getDebugClients()` 中将其 `clientType` 标记为 `'app-shell'`，便于在 `/debug` 调试台的「在线客户端」表里一眼确认原生壳是否已连上。
2. **协议层心跳兼容确认**：
   - OkHttp 客户端开启 `pingInterval(25s)` 发送标准 WS Ping 帧，Node `ws` 库原生自动回复 Pong；服务端既有 30s `ws.ping()` 清扫循环也会由 OkHttp 自动回 Pong，双向死连接 30s 内必然显形。

#### 顺手修复 `/debug` 调试台 3 处问题
- `server/src/services/debugEngine.js`：`forceCry({ delaySec > 0 })` 先释放旧接管再挂延时定时器，避免「刚测完一次马上点延迟 5s 测锁屏」被上一轮到期回调静默取消。
- `server/src/services/notify.js`：`sendNtfy` 异步结果（`sent / http_xxx / error`）以及离线/恢复推送统一写回 `recordDebugEvent('push', ...)`，让 SSE 实时日志完整可观测。
- `server/src/public/debug.html`：将「壳兜底 40s」预设与文案更新为适配原生 WS 的「后台/杀 JS 秒推验证」，并清理 SSE 重连定时器防重复建连。

---

### 2.2 Android 原生插件改造（`uts-keepalive`，需重打 1 次自定义基座）

#### 修改 `uniapp/src/uni_modules/uts-keepalive/utssdk/app-android/index.uts`
1. **用 OkHttp WebSocket 替代 30s HTTP 轮询**：
   - 复用 `uniapp/src/uni_modules/uts-wavrec/utssdk/app-android/index.uts` 已通过云端编译验证的 `dc.squareup.okhttp3.WebSocket` / `WebSocketListener` 写法（不改 `config.json` 依赖）。
   - 连接地址：`serverUrl`（`http://` → `ws://`、`https://` → `wss://`）拼接 `/ws?ftoken={token}&mode=alert`。
   - `OkHttpClient.Builder()` 配置：
     - `connectTimeout(8, SECONDS)`
     - `readTimeout(0, SECONDS)`（WS 长连接必须为 0，由心跳负责探活）
     - `pingInterval(25, SECONDS)`（协议层双向保活）
2. **断线自愈 + 切网瞬时重连**：
   - `onClosed` / `onFailure`：
     - 若 HTTP 握手返回 `401` 或 `403`（凭据被吊销）：置 `authBlocked = true`，停止重连，常驻通知切「监护已中断 · 请重新登录」。
     - 其他网络异常：通过 `Handler.postDelayed` 执行指数退避重连（`2s → 4s → 8s → 15s → 30s` 封顶），`onOpen` 成功后清零退避计数。
   - 注册 `ConnectivityManager.NetworkCallback`（API 24+）：监听 `onAvailable`，Wi-Fi / 移动数据切换或闪断恢复时，若当前未连接且未 `authBlocked`，**立刻触发重连**，不等退避倒计时。
3. **事件处理与防漏补响**：
   - `init` 帧：同步服务端 `cryAlertEnabled` 真值；若断线重连瞬间的 `status == 'crying'` 且此前未告警，立即触发补响（堵住断网几秒内的哭声漏报）。
   - `deviceSettings` 帧：实时更新内存 `cryAlertEnabled`。
   - `statusChange` 帧：
     - `to == 'crying'`：检查四重门控（`pushNotify == true` 且 `cryAlertEnabled == true` 且 `!appForeground || debugAllowFg` 且 非 60s 节流内或 `debugBypass`）→ **毫秒级弹出高优先级告警通知**。
     - `to != 'crying'`：复位 `prevCrying` 并 `cancel(ALERT_NOTIFICATION_ID)`。
   - `familyChanged` 帧：若当前成员被移除/家庭解散，停连并切中断态。
4. **强提醒通知渠道升级（适配白天客厅/厨房环境）**：
   - 新增独立通知渠道 `baby_cry_alert_v2`（Android 8+ 渠道创建后不可改震动/铃声，用新 ID 确保生效）：
     - `IMPORTANCE_HIGH`（锁屏弹窗 + 顶部横幅）
     - 显式长震动模式 `[0, 500, 250, 500, 250, 800]`
     - 高辨识度提示音（可选走 `AudioAttributes.USAGE_ALARM` 闹钟音频流，防白天误调小通知音量听不见）
     - 调试模式下支持 `[调试 #N]` 标题与独立通知 ID 堆叠（与 `/debug` 连发压测对齐）。
5. **常驻通知三态更直观**：
   - **实时在线**：「宝宝监护中 · 实时在线」（副文：锁屏也能秒收哭声提醒）
   - **重连中**：「宝宝监护中 · 网络重连中…」（网络闪断时诚实提示，恢复即切回）
   - **已中断**：「监护已中断」（未登录或凭据失效，点开恢复）
6. **新增轻量导出方法**（遵循 UTS 零 lambda 原则）：
   - `setForeground(fg: boolean)`：App 前后台切换时同步（纯内存态）。
   - `setDebugMode(enabled: boolean)`：与前端调试开关同步（纯内存态，重启归零）。
   - `getWsState(): number`：`0=断开 / 1=连接中 / 2=已连接 / 3=凭据失效`（供首页诊断条与守护页实时展示）。
7. **UTS 编译红线核对（遵守 `AGENTS.md`）**：
   - 仅使用 `dc.squareup.okhttp3.*`，不往 `config.json` 写 okhttp 依赖；
   - `interface.uts` 只留文档注释零代码；
   - 顶层导出函数不带 lambda 参数；
   - 数字常量用 `let` 而非 `const`（避免内联字面量剥离 `.toInt()/.toLong()`）；
   - 所有 `catch (e)` 带异常变量；
   - `start()` 保留 Service / Receiver / Listener 类引用防云端 `bundleKotlin` tree-shake。

#### 同步接口声明与跨端空桩
- `uniapp/src/uni_modules/uts-keepalive/utssdk/interface.uts`（仅文档注释）
- `uniapp/src/uni_modules/uts-keepalive/utssdk/app-ios/index.uts`（同步新增空桩）
- `uniapp/src/types/uts-keepalive.d.ts`（同步 TS 类型定义）

---

### 2.3 uniapp 业务层联动（`uniapp/src/`）

- `uniapp/src/utils/keepalive.ts`：
  - 封装并导出 `setKeepAliveForeground(fg)`、`setKeepAliveDebugMode(v)`、`getKeepAliveWsState()`、`isKeepAliveWsConnected()`。
  - `updateConfig` 变更 `serverUrl` / `familyToken` 时触发原生层立即重连（不再等 30s 周期）。
- `uniapp/src/App.vue`：
  - `onShow` → `setKeepAliveForeground(true)`；`onHide` → `setKeepAliveForeground(false)` + `syncKeepAliveConfig()`。
- `uniapp/src/utils/notify.ts`：
  - 防双响判定：若当前在 Android 且 `isKeepAliveRunning()` 且 `getKeepAliveWsState() === 2`（原生 WS 正在接管告警），JS 侧直接 return 让权；否则照常走 `uni.createPushMessage` 兜底。
- `uniapp/src/utils/debugMode.ts` & `uniapp/src/pages/home/index.vue`：
  - `setDebugMode(v)` 同步通知原生层 `setKeepAliveDebugMode(v)`。
  - 首页调试诊断条增加原生壳连接态显示（如 `壳WS:在线` / `重连中`），测试守护时一眼看清。
- `uniapp/src/pages/background-guard/index.vue`：
  - 更新说明文案：去掉「30 秒轮询兜底」，如实展示「原生实时连接」状态，并增加**「最近任务栏加锁」**一步引导（白天防家里人习惯性点一键清理）。

---

## 3. 家庭手机一次性部署清单（白天午睡稳如磐石的关键）

Phase 1 上线后，在家里每台需要接收提醒的安卓手机上，**仅需一次性做 30 秒设置**：
1. 打开 App → 后台守护页 → 开启「后台保活」并点击「忽略电池优化」放行；
2. 点击「自启动管理」→ 允许自启动 + 允许后台活动（华为 EMUI 在「应用启动管理」关闭自动管理，三项全开）；
3. 呼出系统多任务列表，**向下拉/点击宝宝监护器卡片右上角加一把锁🔒**（防止家人习惯性点「一键清理」把后台划掉）。

完成后，**白天哄睡不需要任何人专门打开 App**，手机放桌子上锁屏或刷别的软件，宝宝一哭 1 秒内全员手机响铃。

---

## 4. Phase 2 可选增强（按家里手机品牌决定是否投入）

先用 Phase 1 实际照看宝宝 1~2 周，如果出现「家人手机没加锁还是被误杀」的情况，再按需补系统级厂商离线通道（依然 **100% 走自家 App，不装任何第三方 App**）：

| 家里手机类型 | 对应自家系统推送通道 | 个人开发者门槛 | 备注 |
|---|---|---|---|
| **华为 / 荣耀** | 华为 Push Kit（HMS） | **个人实名认证可开通基础推送** | 白天午睡不受凌晨 0~6 点息屏管控；需配置签名 SHA256 指纹 |
| **iPhone** | Apple APNs | 个人 Apple Developer 账号（$99/年） | 离线必达，支持 `time-sensitive` 时效性打断专注模式 |
| **小米 / OPPO / vivo** | 各自厂商离线通道 | 多要求企业主体 / 软著审核 | 个人阶段优先靠 Phase 1 原生壳 + 后台加锁覆盖 |

---

## 5. 施工步骤与真机验收清单

### 施工顺序
1. **Step 1（服务端）**：`ws/handler.js` 增加 `mode=alert` 精简通道 + 修复 `/debug` 3 处小问题 → 跑全套服务端单测 `pnpm test`。
2. **Step 2（UTS 插件）**：改造 `uts-keepalive` Android 端为原生 OkHttp WebSocket + NetworkCallback + 强提醒通道 → 跑 `node scripts/check-uts.mjs uts-keepalive` 本地零报错验证。
3. **Step 3（uniapp 前端）**：接入 `keepalive.ts` / `App.vue` / `notify.ts` 防双响 / 首页诊断条 / 守护页引导 → 跑 `pnpm run lint` 与 `pnpm run type-check`。
4. **Step 4（打包与真机验收）**：云端重打 1 次自定义基座，装到真机上配合 `/debug` 调试台逐项验收。

### 真机验收标准（全部用 `/debug` 调试台实测）
- [ ] **连接观测**：手机装好打开后，`/debug` 在线客户端列表同时可见 `app` 与 `app-shell`；退后台/杀 JS 后 `app-shell` 仍保持在线。
- [ ] **秒级推送（锁屏）**：点 `/debug`「延迟 5s（测锁屏）」立刻锁屏 → 第 5 秒后 **1~2 秒内**手机亮屏响铃+震动，弹出自家 App 告警通知。
- [ ] **秒级推送（切别的 App）**：切到微信/抖音刷 2 分钟，点「模拟一次哭声」→ **1 秒内**顶部横幅弹出并响铃，点击直达自家 App。
- [ ] **短哭声不漏**：模拟 5 秒短哭声 → 锁屏状态下准确触发，不漏报；恢复安静后通知自动清除。
- [ ] **杀 JS / 重启自愈**：模拟杀进程（`START_STICKY` 重建）或重启手机后**不打开 App**，等开机完成 30 秒后点「模拟一次哭声」→ **1 秒内**原生壳直接弹告警（不再需要等 90s + 30s）。
- [ ] **切网自愈**：手机断开 Wi-Fi 切 4G，5 秒后点模拟哭声 → 正常秒推（验证 `NetworkCallback` 瞬时重连）。
- [ ] **不双响**：App 后台运行且原生 WS 在线时，触发一次哭声仅弹出 **1 条**通知，不重复轰炸；连发压测（调试模式开）正常按序号堆叠。
- [ ] **总闸与开关尊重**：关闭设备级「哭声提醒」总闸或关闭本机「推送通知」后，原生壳静默不响；Token 被登出/吊销后停止重连并把常驻通知切为「监护已中断」。
