# 方案：开发自测 Web 调试台与 Debugger 模式

> 日期：2026-12-02
> 目标：在不依赖真实 ESP32 硬件的情况下，通过电脑浏览器 Web 调试台一键模拟哭声、多状态、实时音量与事件，验证 App 前台/后台/锁屏/杀进程壳轮询/ntfy 兜底全链路推送；同时建立前后端联动的 Debugger 模式，并确保即使代码推上公开仓库/公网部署也不会被外人滥用。

---

## 1. 设计原则与约束

1. **零原生改动、无需重打基座**：仅修改 `server/` 与 `uniapp/` 的 JS/TS 层，不改任何 UTS 插件代码，真机热推秒生效。
2. **安全隔离优先（严守 `AGENTS.md`）**：
   - 调试能力默认物理关闭，生产环境硬熔断禁止挂载。
   - 不在源码、示例配置或调试接口响应中硬编码/回显任何真实密钥、Token、Topic 或本地绝对路径。
3. **跨平台兼容**：`uniapp/` 新增/修改代码一律使用 `uni.*` API，不使用 `window` / `document` / `navigator` / `localStorage`。
4. **ESM 规范**：`server/` 为 `"type": "module"`，相对导入必须带 `.js` 扩展名；错误响应遵循既有 `ApiError` / `ok()` 契约。

---

## 2. 整体架构

```mermaid
flowchart TB
    subgraph Browser["电脑浏览器：Web 调试台 (/debug)"]
        Auth["鉴权区<br/>DEBUG_KEY + Owner Token<br/>(仅存 sessionStorage)"]
        Panel["快捷操控面板<br/>哭声预设 / 多状态 / RMS滑块 / 连发压测"]
        Monitor["Debugger 实时观测<br/>SSE 实时日志 / 在线客户端 / 冷却倒计时"]
    end

    subgraph Guard["四重安全防线 (任一层不满足即回 404)"]
        G1["1. NODE_ENV !== production 硬熔断"]
        G2["2. DEBUG_MODE=true 且已配 DEBUG_KEY"]
        G3["3. 仅允许本机/内网 IP (防公网扫描)"]
        G4["4. X-Debug-Key + Owner Token + 限流"]
    end

    subgraph Server["Node.js Server (Debugger 引擎)"]
        Engine["debugEngine 编排器<br/>Override 冲突锁 / 定时恢复 / 压测队列"]
        Detector["Detector 状态机<br/>forceStatus / emitNoise"]
        WS["WS 广播<br/>statusChange (含可选 debug 字段) + volume"]
        Ntfy["ntfy 推送<br/>支持 bypassThrottle + 投递回执"]
    end

    subgraph App["手机 App (开发者选项 -> 调试模式)"]
        WSClient["useBabyMonitor<br/>实时接收状态 & 音量"]
        Notify["notify.ts<br/>Debug 模式下绕过 60s 节流<br/>显示 [调试 #N]"]
        Badge["顶部轻量诊断条<br/>WS 活性 / 末帧耗时 / 调试通知计数"]
    end

    Panel --> G1 --> G2 --> G3 --> G4 --> Engine
    Monitor <-->|"SSE 实时事件流"| Engine
    Engine --> Detector
    Detector --> WS --> WSClient --> Notify
    Detector --> Ntfy
    WSClient --> Badge
```

---

## 3. 四重安全防线（防止公网/外人滥用）

| 防线层级 | 实现方式 | 防护目的 |
|---------|---------|---------|
| **第 1 层：生产环境硬熔断** | `server/src/index.js` 启动时检查 `process.env.NODE_ENV === 'production'`；若是生产环境，**绝对跳过挂载** `/debug` 与 `/api/debug/*`（即使 `.env` 误配 `DEBUG_MODE=true` 也只打警告日志不挂载） | 代码部署到公网生产环境后物理不存在调试入口 |
| **第 2 层：无默认值双 env 总闸** | 必须同时配置 `DEBUG_MODE=true` 且 `DEBUG_KEY` 长度 ≥ 16；任一缺失则不挂载。源码和 `server/.env.example` **绝不提供默认密钥** | 防止拉代码默认启动裸奔 |
| **第 3 层：来源 IP 限制（默认仅内网）** | 默认 `DEBUG_ALLOW_PUBLIC=false`，仅放行回环（`127.0.0.1`、`::1`、`::ffff:127.0.0.1`）与 RFC1918 私网（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）；公网 IP 直接返回标准 `404 NOT_FOUND` | 防止外网扫描器探测接口存在（连 403 指纹都不给） |
| **第 4 层：双凭据校验 + 防爆破限流** | 所有 `/api/debug/*` 接口必须同时校验：<br>1. `X-Debug-Key`（定长逐字节异或比较，同 `verifyDeviceToken`）<br>2. `X-Family-Token`（复用 `requireFamilyToken(familyStore, { requireOwner: true })`）<br>并挂 `express-rate-limit`（15 分钟最多 30 次鉴权失败） | 即使局域网内有人打开页面，无 `.env` 中 `DEBUG_KEY` + 有效 `owner` token 也无法操作 |

> **脱敏约束**：调试接口与 SSE 事件流中**绝不返回** `DEBUG_KEY`、`DEVICE_TOKEN`、`NTFY_TOPIC`、`NTFY_TOKEN`、`AUTH_SECRET` 或完整 `familyToken`。在线客户端列表仅返回 `{ id, clientType, role, connectedAt, isAlive }`；ntfy 状态仅返回 `{ enabled, configured, throttleRemainingMs, lastPushResult, lastPushAt }`。

---

## 4. 服务端详细设计

### 4.1 现有模块最小扩展

1. **`server/src/services/detector.js`**
   - 新增 `forceStatus(newStatus, { debug = null, bypassCooldown = false } = {})`：
     - 刷新 `this.lastDataTime = Date.now()`（避免触发 15s 离线看门狗，除非目标态本身是 `offline`）。
     - 若目标态为 `crying` 且当前已是 `crying`（高频连点场景）：允许强制发射 `statusChange`（或先静默切至 `awake` 再切入 `crying`），确保每次点击都有清晰上升沿。
     - 若 `bypassCooldown = true`，忽略 `CRY_COOLDOWN_MS`（5s）限制。
     - 发射 `this.emit('statusChange', { from, to, timestamp, ...(debug ? { debug } : {}) })`；正常业务路径不传 `debug`，事件结构保持向后兼容。
   - 新增 `emitNoise()`：触发 `this.emit('noise', { timestamp: Date.now(), rms: 130 })`，用于模拟睡眠中「有动静」事件。

2. **`server/src/services/notify.js`**
   - `pushCry({ bypassThrottle = false } = {})`：
     - 返回结果对象 `{ status: 'sent' | 'skipped_disabled' | 'skipped_muted' | 'skipped_throttled', throttleRemainingMs }`，供调试日志展示。
     - 当 `bypassThrottle === true` 时跳过 `CRY_THROTTLE_MS` 检查。
   - 新增调试辅助方法：
     - `getNotifyDebugState()`：返回脱敏后的运行态（启用开关、是否已配 topic、剩余节流毫秒数、离线看门狗倒计时状态、最近一次投递结果）。
     - `resetNotifyThrottles()`：清零 `lastPushAt` 并复位离线推送标记。
     - `setOfflineConfirmOverride(ms | null)`：调试模式下临时将离线确认窗口从 60s 缩至例如 3s，方便快速验证离线/恢复推送。

3. **`server/src/ws/handler.js`**
   - `detector.on('statusChange', ({ from, to, timestamp, debug }) => ...)`:
     - 广播时原样透传可选 `debug` 字段：`broadcast({ type: 'statusChange', from, to, timestamp, ...(debug ? { debug } : {}) })`。
     - 若 `to === STATUS.CRYING`，调用 `pushCry({ bypassThrottle: !!debug?.bypassThrottle })` 并把结果发往调试事件总线（如已挂载）。
   - 在 `audio` 消息入口检查 `isDebugOverrideActive()`：模拟接管期间暂缓真实 ESP32 音频帧喂入 `detector`，防止低音量样本 0.5s 内把模拟状态冲掉；解除接管后立刻恢复。
   - 导出调试辅助函数：
     - `getDebugClients()`：返回当前连接摘要（不含 token）。
     - `broadcastDebugVolume({ rms, peak, status, durationSec })`：只广播给 App 客户端。
     - `broadcastDebugListenState(listening)`：模拟广播设备监听态。

### 4.2 新增 `server/src/services/debugEngine.js`

职责：统一管理调试态生命周期，避免多定时器互殴。

- **Override 冲突锁**：
  - 任一调试操控触发时开启 `overrideActive = true`（记录原因与到期时间），同时屏蔽真实 ESP32 `audio` 帧和内置 `simulator.js` 干扰。
  - 若处于模拟在线态（`crying` / `sleeping` / `awake` / `playing`），每 500ms 维持一次模拟 `volume` 帧广播并刷新 `detector.lastDataTime`（防止 15s 离线看门狗误判离线）。
  - 模拟 `offline` 时停止维持心跳，直接置为 `offline`。
  - 模拟时长到期自动恢复到指定态（默认 `awake` 或 `sleeping`），或用户点击「释放接管」立即清空所有定时器并释放锁。
- **调试序号与高频连发队列**：
  - 维护递增序号 `seq`（每次哭声触发 `+1`），随 `debug` 字段下发到 App（如 `[调试 #3]`）。
  - 支持 `delaySec`（`0 ~ 60` 秒延迟触发）与连发压测（如 `count: 5, intervalSec: 2`）。
- **历史库隔离**：
  - `recordHistory` 默认 `false`（不调 `dataStore.addRecord()`）；显式传 `true` 时写入 SQLite，用于顺带验证历史页/首页红点/统计页。
- **调试事件总线（EventEmitter）**：
  - 记录最近 100 条结构化事件（`time, kind, summary, detail`），向 SSE 客户端实时推送。

### 4.3 新增 `server/src/routes/debug.js`

挂载前提（在 `server/src/index.js` 中判定）：
```js
const debugEnabled = process.env.NODE_ENV !== 'production'
  && process.env.DEBUG_MODE === 'true'
  && (process.env.DEBUG_KEY || '').length >= 16;
```

路由清单（统一受四重防线保护）：

| 方法与路径 | 说明 | 请求体 / 查询参数 |
|-----------|------|------------------|
| `GET /debug` | 返回 `server/src/public/debug.html`（受第 1~3 层保护：非生产 + 总闸开 + 内网 IP） | — |
| `GET /api/debug/state` | 获取全量调试状态快照（detector、override 锁、在线客户端、deviceSettings、ntfy 脱敏态、OTA 状态） | — |
| `GET /api/debug/events` | SSE 实时事件流（浏览器 `EventSource` 不方便带自定义 Header，可用 `POST /api/debug/sse-ticket` 换取 30 秒一次性短票后以 `?ticket=...` 建连，避免把 `DEBUG_KEY` 或 `ftoken` 放进 URL query） | `?ticket=<一次性短票>` |
| `POST /api/debug/sse-ticket` | 签发一次性 SSE 建连短票（30s 有效、用一次即作废） | — |
| `POST /api/debug/simulate/cry` | 触发一次（或延迟）模拟哭声 | `{ durationSec?: 10, delaySec?: 0, rms?: 320, recordHistory?: false, bypassThrottle?: true, allowForeground?: false, stackNotify?: true }` |
| `POST /api/debug/simulate/burst` | 高频连发压测 | `{ count?: 5, intervalSec?: 2, rms?: 320, bypassThrottle?: true, allowForeground?: false, stackNotify?: true }` |
| `POST /api/debug/simulate/status` | 快捷切换状态 | `{ status: 'sleeping' \| 'awake' \| 'playing' \| 'offline', durationSec?: 0, rms?: number, recordHistory?: false, offlineConfirmSec?: number }` |
| `POST /api/debug/simulate/noise` | 触发一次「有动静」事件 | `{ recordHistory?: true }` |
| `POST /api/debug/simulate/volume` | 手动推送单帧自定义音量（滑块拖动用） | `{ rms: number, peak?: number }` |
| `POST /api/debug/simulate/listen` | 模拟设备监听态广播 | `{ listening: boolean }` |
| `POST /api/debug/simulate/stop` | 停止所有定时模拟/压测，释放 Override 锁 | `{ restoreStatus?: 'sleeping' \| 'awake' \| 'release' }` |
| `POST /api/debug/settings/cry-alert` | 快捷切换设备级 `cryAlertEnabled` 总闸（并广播给在线 App） | `{ cryAlertEnabled: boolean }` |
| `POST /api/debug/reset-throttles` | 清零 ntfy 节流与离线看门狗状态 | — |

### 4.4 新增 `server/src/public/debug.html`

单文件静态页面（纯原生 HTML + CSS + JS，零外部 CDN 依赖）：
- **顶部鉴权栏**：输入 `DEBUG_KEY` 与 `Owner Token`（仅存 `sessionStorage`，刷新保留、关页清空），点击「连接控制台」校验 `/api/debug/state` 并自动建连 SSE。
- **状态总览卡片**：当前状态徽章 + 持续秒数、Override 锁状态、在线 App 数与角色明细、ESP32 在线态、总闸开关（可直接切换）、ntfy 状态与冷却倒计时。
- **哭声模拟主面板**：
  - 醒目大按钮「模拟一次哭声」+ 一键预设（快速 10s / 延迟 5s 测锁屏 / 壳兜底 40s / 持续保持）
  - 连发压测按钮（默认 5 次 × 2s）
  - 选项勾选：高频绕过节流（默认开）、App 前台也弹通知、通知堆叠带序号、写入历史数据库（默认关）
- **多快捷状态与音量面板**：
  - 按钮组：正在睡觉 / 醒着 / 正在玩耍 / 有动静 / 模拟离线 / 离线速推(3s) / 监听开/关 / 释放接管
  - 实时 RMS 滑块（0 ~ 500，实时换算显示 dB 与三分区区间）
- **Debugger 实时日志**：SSE 驱动的毫秒级事件流，支持按类型过滤与清空。

---

## 5. App 端轻量 Debugger 模式设计（`uniapp/`）

### 5.1 新增 `uniapp/src/utils/debugMode.ts`
- 使用 Vue `ref` 维护纯内存态 `debugModeEnabled`（**默认 `false`，不持久化，重启 App 自动归零**，防止日常监护误留调试态）。
- 维护轻量诊断快照 `debugDiag`：`wsConnected`、`lastMsgAt`、`lastStatus`、`debugNotifyCount`。
- 导出 `isDebugMode`、`setDebugMode(v)`、`recordDebugMessage(type)`、`incrementDebugNotify()`。

### 5.2 改动 `uniapp/src/utils/notify.ts`
- `maybeNotifyCry(debug?: { seq?: number; bypassThrottle?: boolean; allowForeground?: boolean; stackNotify?: boolean })`：
  - **非调试模式（默认）**：完全忽略 `debug` 参数，行为与现网 100% 一致（前台不发、60s 节流、`cover: true`）。
  - **仅当 `isDebugMode.value === true` 且 `debug?.bypassThrottle === true` 时**：
    - 允许跳过 60s `THROTTLE_MS` 节流；
    - 若 `debug.allowForeground === true`，允许前台也调用 `uni.createPushMessage`；
    - `title` 使用 `debug.seq ? \`[调试 #${debug.seq}] 宝宝哭了\` : '宝宝哭了'`；
    - `cover` 跟随 `!debug.stackNotify`（堆叠模式不覆盖，连续触发可见多条）。

### 5.3 改动 `uniapp/src/hooks/useBabyMonitor.ts`
- `WsMessage` 增加可选字段：
  ```ts
  debug?: {
    seq?: number;
    bypassThrottle?: boolean;
    allowForeground?: boolean;
    stackNotify?: boolean;
  };
  ```
- `notifyOnCryTransition(next?: string, debug?: WsMessage['debug'])`：
  - 当 `next === 'crying'` 且（`status.value.status !== 'crying'` **或** `isDebugMode.value && debug?.bypassThrottle`）时调用 `maybeNotifyCry(debug)`。
- 在 `onOpen` / `onMessage` / `onClose` 时更新 `debugDiag`（仅轻量赋值，零性能开销）。

### 5.4 改动 `uniapp/src/pages/settings/index.vue` 与 `uniapp/src/pages/home/index.vue`
- `settings/index.vue` 现有隐藏的「开发者选项」（连点 5 次「关于与帮助」展开）中追加两行：
  1. **调试模式（高频推送）**：`AppSwitch` 切换 `setDebugMode`，副文提示「绕过 60 秒推送节流并显示诊断条，重启自动关闭」。
  2. **复制调试 Token**（仅 `familyRole === 'owner'` 显示）：点击调用 `uni.setClipboardData` 复制当前 owner token 并 toast「已复制，请勿外泄」（页面不展示明文、不打印 console）。
- `home/index.vue`：仅在 `v-if="isDebugMode"` 时顶部渲染一条半透明紧凑诊断条（显示 `DEBUG · WS在线/断开 · 末帧 Xs 前 · 通知 #N`，点击可快速关闭）。

---

## 6. 环境变量说明（追加至 `server/.env.example`）

```env
# ---- 开发调试台与 Debugger 模式（生产环境严禁开启，且 NODE_ENV=production 时代码硬熔断）----
# 默认 false；必须同时配置长度 >= 16 的 DEBUG_KEY 才会生效
DEBUG_MODE=false
# 调试访问密钥（无默认值，严禁提交真实值）。生成：openssl rand -hex 16
DEBUG_KEY=
# 是否允许非本机/非局域网 IP 访问调试台（默认 false，公网来源一律返回 404）
DEBUG_ALLOW_PUBLIC=false
```

本地启动示例：
```bash
# server/.env 中配置 DEBUG_MODE=true 与 DEBUG_KEY=<随机串> 后：
cd server
NO_SIMULATOR=true pnpm run dev
# 浏览器打开 http://localhost:3001/debug（端口以 .env 的 PORT 为准）
```

---

## 7. 变更文件总览

### 新增文件
- `server/src/services/debugEngine.js`
- `server/src/routes/debug.js`
- `server/src/public/debug.html`
- `server/test/debug-mode.test.mjs`
- `uniapp/src/utils/debugMode.ts`

### 修改文件
- `server/src/services/detector.js`
- `server/src/services/notify.js`
- `server/src/ws/handler.js`
- `server/src/index.js`
- `server/.env.example`
- `uniapp/src/utils/notify.ts`
- `uniapp/src/hooks/useBabyMonitor.ts`
- `uniapp/src/pages/settings/index.vue`
- `uniapp/src/pages/home/index.vue`

---

## 8. 实施步骤与验收清单

### Phase 1：服务端防线 + Debug 引擎 + 单测
- [ ] `NODE_ENV=production` 时即使 `DEBUG_MODE=true` + 已配 `DEBUG_KEY`，`/debug` 与 `/api/debug/*` 均返回 `404`
- [ ] `DEBUG_MODE=false` 或 `DEBUG_KEY` 为空 / 短于 16 位时，全部返回 `404`
- [ ] 模拟公网来源 IP（`DEBUG_ALLOW_PUBLIC=false`）访问 `/debug` 与 `/api/debug/*` 返回 `404`
- [ ] 缺少/错误 `X-Debug-Key`、匿名或 `member` token 调用 `/api/debug/*` 被拒；仅正确 `X-Debug-Key` + `owner` token 通过
- [ ] 连续高频调用 `/api/debug/simulate/cry` 5 次，WS 收到 5 次 `statusChange(→crying)` 且 `debug.seq` 递增
- [ ] 多状态切换（`sleeping`/`awake`/`playing`/`offline`/`noise`）、音量推流、Override 锁与释放均符合预期
- [ ] 默认 `recordHistory=false` 时不往 SQLite `samples` 表写脏数据
- [ ] `/api/debug/state` 与 SSE 事件中不含任何真实密钥/Token/Topic
- [ ] `cd server && pnpm test` 全套测试通过

### Phase 2：Web 调试台（`/debug`）
- [ ] 浏览器打开 `/debug`，输入 `DEBUG_KEY` 与 `Owner Token` 后状态看板与 SSE 实时事件流正常更新
- [ ] 哭声预设、连发压测、多快捷状态按钮、RMS 滑块、总闸切换、冷却重置全部可用

### Phase 3：App 端轻量 Debug 模式 + 联调检查
- [ ] `cd uniapp && pnpm run lint && pnpm run type-check` 零报错
- [ ] App 关闭调试模式时，即使服务端发 `debug.bypassThrottle=true`，仍严格遵守 60s 节流
- [ ] App 开启调试模式后，电脑 Web 端 5 秒内连续触发 3 次哭声，手机后台/锁屏连续弹出 3 条带序号通知
- [ ] 测试关闭设备级「哭声提醒」总闸后，手机端与 ntfy 均静默不推
- [ ] 测试杀掉 App 进程后选「壳兜底 40s」，Android `uts-keepalive` 30s 壳轮询与 ntfy 均能正常触发
