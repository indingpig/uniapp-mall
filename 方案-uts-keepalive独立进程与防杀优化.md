# 方案：后台保活进阶优化（独立轻进程 + 华为 Push Kit 直连离线推送）

> 日期：2026-12-03
> 目标：分两个阶段彻底提升 Android 端哭声提醒的后台可达率：
> - **阶段一（进程层优化）**：把 `KeepAliveService` 拆到 `:keepalive` 独立轻进程（内存从 ~213 MB 降至 ~15 MB），补齐真实进程存活判定、`onTaskRemoved()` 自救与 `JobScheduler` 15 分钟巡检。
> - **阶段二（路线 A：系统级通道穿透强停）**：直接集成华为 **Push Kit**（轻量 UTS 客户端取 Token + 现有 Node.js `server/` 直调华为 REST API），即使 App 被华为 `iAware` 强停（`stopped=true`），依然由系统常驻 HMS Core 通道把哭声弹到锁屏与通知栏。

---

## 1. 现状问题与两阶段边界

### 1.1 现状痛点（基于真机 `ELE-AL00` 实测）
1. **主进程过大易被连坐回收**：当前 `KeepAliveService` 与 uni-app WebView/JS 引擎同跑在主进程（实测 PSS 约 **213 MB**），系统内存紧张（LMK）或清理 UI 进程时会连带把原生壳 WS 一锅端。
2. **`isRunning()` 存在假阳性**：当前依赖同进程内存变量 `running`，服务被系统异常强杀后无法回落为 `false`，可能导致守护页与 `notify.ts` 让权判定失真。
3. **划卡强停（`stopped=true`）无法靠客户端自保**：华为 `iAwareF[SystemManager]` 对未加锁应用划卡会直接打上 `stopped=true`，按 UID 杀光整包所有进程并冻结所有广播/定时器/Job。

### 1.2 两阶段各自解决什么问题
| 阶段 | 解决的场景 | 仍需依赖的前提 |
|---|---|---|
| **阶段一：`:keepalive` 独立轻进程 + 自救** | 低内存 LMK 回收、主进程崩溃、非强停划卡自救、锁屏休眠保活、`isRunning()` 真实准确 | 需配合多任务加锁 + 手动启动管理（防被打 `stopped=true`） |
| **阶段二：路线 A 华为 Push Kit 直连** | **彻底穿透 `force-stop`（`stopped=true`）**——就算不小心把 App 划掉杀光，华为系统 HMS Core 照样下发锁屏告警 | 需个人华为开发者账号、自有签名证书 SHA-256 指纹、申请 `DEVICE_REMINDER` 自分类权益 |

---

## 2. 阶段一：`:keepalive` 独立轻进程与防杀自救

### 2.1 跨进程架构设计

给 `KeepAliveService` 加上 `android:process=":keepalive"` 后，**主进程（JS 运行时）与 `:keepalive` 进程不再共享任何内存变量**（`running` / `wsState` / `appForeground` / `debugMode` / `serviceRef` 全部隔离），且 Android 已废弃 `SharedPreferences` 的 `MODE_MULTI_PROCESS`（跨进程读写会命中旧缓存）。

因此采用 **「单进程独占写 SP + 同包显式广播/Intent 下行 + 原子状态文件/进程表上行」**，零 AIDL 编译依赖，100% 兼容 UTS `check-uts.mjs` 与云端 `bundleKotlin`：

```mermaid
flowchart LR
    subgraph Main["主进程 (com.sheldon.babycry / JS + WebView)"]
        JS["keepalive.ts / App.vue / debugMode.ts"]
        Reader["isRunning(): ActivityManager 查活 + PID 校验<br/>getWsState(): 读原子状态文件 keepalive_state.txt"]
    end

    subgraph Shell["独立轻量进程 (:keepalive / ~15 MB 无 WebView)"]
        Svc["KeepAliveService<br/>(OkHttp WS + WakeLock + 告警通知)"]
        Ctrl["动态 BroadcastReceiver<br/>(RECEIVER_NOT_EXPORTED)"]
        Boot["BootReceiver + ReviveReceiver<br/>(同属 :keepalive 进程)"]
        Job["KeepAliveJobService<br/>(15min 兜底巡检)"]
        SP["SharedPreferences<br/>(仅 :keepalive 进程独占读写)"]
    end

    JS -->|"start: 写 enabled.flag + startForegroundService<br/>stop: 删 enabled.flag/state + cancelJob + stopService"| Svc
    JS -->|"updateConfig / setForeground / setDebugMode:<br/>同包显式 Intent 广播"| Ctrl
    Ctrl --> Svc
    Svc -->|"独占读写配置，零跨进程脏读"| SP
    Flag["filesDir/keepalive_enabled.flag<br/>(主进程同步增删，消除 stop 竞态)"] -.->|"存在=允许拉活"| Boot
    Flag -.->|"存在=允许拉活"| Job
    Flag -.->|"存在=允许拉活"| Svc
    Svc -->|"原子写 temp + renameTo<br/>(pid,wsState,updatedAt)"| StateFile["filesDir/keepalive_state.txt"]
    StateFile --> Reader
```

#### 四条关键设计原则
1. **`SharedPreferences` 单进程独占读写（配置） + 哨兵文件消除 `stop()` 竞态（开关）**：
   - 将 `KeepAliveService`、`BootReceiver`、`KeepAliveReviveReceiver`、`KeepAliveJobService` 全部声明在 `android:process=":keepalive"`；
   - **只有 `:keepalive` 进程读写 `baby_keepalive` SharedPreferences**（存 `server_url` / `family_token` / `push_notify`），主进程不再直接读写该 SP。
   - **启停总开关改用哨兵文件 `filesDir/keepalive_enabled.flag`（不走异步广播写 SP，也不在 `onDestroy` 写 SP）**：
     - 避免竞态：`stopService()` 经 AMS Binder 直达，可能先于 `ACTION_STOP` 广播销毁动态 `CtrlReceiver`，导致 SP 里的 `enabled` 未写回 `false` 而开机复活；同时**严禁在 `onDestroy()` 里写 `enabled=false`**（系统回收/升级也会走 `onDestroy`，会误关用户保活）。
     - 落地方案：主进程 `start()` 前先同步创建 `keepalive_enabled.flag`；主进程 `stop()` 前先**同步删除 `keepalive_enabled.flag` 与 `keepalive_state.txt`**，再直接 `jobScheduler.cancel(JOB_ID)` + `stopService(intent)`。
     - `BootReceiver`、`onTaskRemoved()`、`KeepAliveReviveReceiver`、`KeepAliveJobService` 全部以 `keepalive_enabled.flag.exists()` 作为允许拉活门控——同步落盘、零竞态、服务未跑时调用 `stop()` 同样生效（老版本升级由 `App.vue onLaunch` 走 `startKeepAlive()` 自动补建 `flag`）。
2. **主进程 → `:keepalive` 进程下行指令分流**：
   - **`start(serverUrl, familyToken, pushNotify)`**：同步创建 `keepalive_enabled.flag`、记录主进程 `lastStartRequestAt`，再用 `startForegroundService(intent)` 携带 `ACTION_START` 及全量 extras（含主进程缓存的 `lastForeground` / `lastDebugMode`）直达 `KeepAliveService.onStartCommand()`。
   - **快启快停服务侧防御**：用户连续快点「开 → 关」时，异步排队的 `startForegroundService` 可能在 `stop()` 删完 `flag` 之后才拉起 `:keepalive` 进程；因此 `KeepAliveService.onCreate()` 仍先履行 `startForeground()`（避免 Android 8+ 抛 `ForegroundServiceDidNotStartInTimeException`），但在 `onCreate()` 若发现 `!keepalive_enabled.flag.exists()` 则跳过 `acquireWakeLock()` / `startConnect()`，并在 `onStartCommand()` 首行自查 `if (!keepalive_enabled.flag.exists()) { stopSelf(); return Service.START_NOT_STICKY; }` 立即干净退出。
   - **`stop()`**：同步清除 `lastStartRequestAt`、删除 `keepalive_enabled.flag` 与 `keepalive_state.txt`、`jobScheduler.cancel(JOB_ID)`、`stopService(intent)`（完全不依赖动态广播）。
   - **`updateConfig()` / `setForeground()` / `setDebugMode()`**：先更新主进程本地缓存（供下次 `start()` 冷启带过去），再发同包显式广播 `Intent(ACTION_CTRL).setPackage(ctx.getPackageName())`，由运行中的 `KeepAliveService` 动态注册的 `CtrlReceiver`（Android 13+ 传 `Context.RECEIVER_NOT_EXPORTED`）即时接收处理——零 `ForegroundServiceDidNotStartInTimeException` 风险，也不会误拉起已停服务。
3. **`:keepalive` 进程 → 主进程同步只读上行（保持 `interface.uts` 同步返回契约）**：
   - `:keepalive` 进程在 `onCreate`、每次 `wsState` 变化、`onDestroy` 时，通过「写 `keepalive_state.tmp` → `renameTo(keepalive_state.txt)`」原子写入一行：`{pid},{wsState},{timestampMs}`（`onDestroy` 清理状态文件）。
   - 主进程 `isRunning()`：
     1. 通过 `ActivityManager.getRunningAppProcesses()` 查找 **`proc.processName == "${pkg}:keepalive"`** 的存活进程 PID；
     2. 读取 `keepalive_state.txt`，仅当 `filePid == alivePid` 且 `wsState >= 0` 时返回 `true`（结合进程名精确匹配，无需高频刷盘即可杜绝跨应用 PID 复用误判；服务被杀瞬间立刻回落 `false`）；
     3. **冷启短暂窗口容忍（P2）**：`start()` 后 **1500ms 宽限窗口**内（且未调 `stop()`、`keepalive_enabled.flag` 存在），若 `:keepalive` 进程尚未完成 `onCreate` 写文件，`isRunning()` 宽容返回 `true`（避免设置页闪一下「已中断」警告）；而 **`getWsState()` 不走宽限**，仍如实返回 `0`，保证 `notify.ts` 的 `isKeepAliveWsConnected()` 在壳未真正连上前不误让权（fail-safe）。
   - 主进程 `getWsState()`：校验 `proc.processName == "${pkg}:keepalive" && proc.pid == filePid` 后返回 `wsState`（0=断开 / 1=连接中 / 2=已连接 / 3=凭据失效），否则返回 `0`。
4. **后台拉起 FGS 统一异常兜底（Android 12+）**：
   - 收口统一辅助函数 `safeStartKeepAliveService(ctx)`，供 `BootReceiver`、`KeepAliveReviveReceiver`、`KeepAliveJobService` 三处后台拉活共用，统一 `try / catch (e)` 捕获 API 31+ `ForegroundServiceStartNotAllowedException` 及 ROM 限制异常，静默降级不崩溃。

### 2.2 防杀自救补漏
- **`KeepAliveService.onTaskRemoved(rootIntent : Intent | null)`**：若 `keepalive_enabled.flag.exists()` 为 `true`，通过 `AlarmManager.set(ELAPSED_REALTIME_WAKEUP, elapsed + 1500L, pendingIntent)` 预约 1.5s 后唤醒 `KeepAliveReviveReceiver`（`exported="false"`，`:keepalive` 进程），经 `safeStartKeepAliveService(ctx)` 尝试拉回服务（不使用需特殊权限的 `setExact`）。
- **`KeepAliveJobService extends JobService`**（`BIND_JOB_SERVICE`，`:keepalive` 进程）：`start()` 时调度 15 分钟周期巡检（`setPersisted(true)`、`NETWORK_TYPE_ANY`），`stop()` 时由主进程同步 `cancel(JOB_ID)`；触发 `onStartJob` 时若 `keepalive_enabled.flag.exists()` 且服务未活，经 `safeStartKeepAliveService(ctx)` 尝试拉起（API 31+ `JobService` 非官方后台启 FGS 豁免场景，必须 `try/catch` 兜底 `ForegroundServiceStartNotAllowedException`，在白名单/自启动放行的机型上生效、受限机型静默降级不崩），随后调用 `jobFinished(params, false)`。

### 2.3 阶段一变更文件清单
| 文件 | 变更 | 说明 |
|---|---|---|
| `uniapp/src/uni_modules/uts-keepalive/utssdk/app-android/AndroidManifest.xml` | 修改 | `KeepAliveService`/`BootReceiver` 加 `android:process=":keepalive"`；新增 `KeepAliveReviveReceiver` 与 `KeepAliveJobService` |
| `uniapp/src/uni_modules/uts-keepalive/utssdk/app-android/index.uts` | 修改 | 跨进程命令收发、原子状态文件 + `ActivityManager` 查活、`onTaskRemoved()`、自救 Receiver 与 JobService、`start()` 中显式引用 6 个类防 `bundleKotlin` tree-shake |
| `uniapp/src/uni_modules/uts-keepalive/utssdk/interface.uts` | 小改 | 更新文档注释（对外函数签名零变更） |
| `uniapp/src/types/uts-keepalive.d.ts` | 小改 | 更新 `isRunning()` 注释 |

---

## 3. 阶段二（路线 A）：华为 Push Kit 直连离线推送

> 设计动机：本项目已有成熟的 Node.js `server/`，路线 A **不引入 uniCloud 外部云函数层、零平台月费、架构最简**，且能真正穿透华为 `iAware` 强停（`stopped=true`）。

### 3.1 总体链路

```mermaid
flowchart LR
    subgraph App["App 端（华为手机）"]
        HMS["uts-hms-push 插件<br/>HmsInstanceId.getToken()"]
        Upload["登录后 / token 变化时<br/>POST /api/baby/push-token"]
    end

    subgraph Server["Node.js Server"]
        Store["familyStore<br/>按会话/成员保存 hmsToken<br/>(仅存 server/data/family.json)"]
        Bridge["huaweiPush.js<br/>OAuth2 AccessToken 缓存<br/>+ REST messages:send"]
        Gate["防双响策略<br/>仅当该会话无在线 WS<br/>(或兜底模式) 时发 HMS"]
    end

    subgraph Huawei["华为云 + 手机系统进程"]
        OAuth["oauth-login.cloud.huawei.com<br/>/oauth2/v3/token"]
        PushAPI["push-api.cloud.huawei.com<br/>/v1/{clientId}/messages:send"]
        HMSCore["手机系统 HMS Core<br/>(独立于 App 存活)"]
    end

    HMS --> Upload --> Store
    Server -->|"crying 触发"| Gate --> Bridge
    Bridge <--> OAuth
    Bridge -->|"category: DEVICE_REMINDER"| PushAPI --> HMSCore
    HMSCore -->|"锁屏横幅 + 响铃 + 震动<br/>(即使 App stopped=true)"| App
```

### 3.2 前置准备工作（华为开发者联盟后台）
1. 登录 [华为开发者联盟](https://developer.huawei.com/) 完成个人实名认证，进入 **AppGallery Connect（AGC）**：
   - 新建项目 → 添加 Android 应用，包名严格填 **`com.sheldon.babycry`**（与打包一致）。
   - 生成/使用你**自有的正式签名证书（`.keystore`）**，提取 **SHA-256 证书指纹**填入 AGC「项目设置 → 常规 → 应用」中（**不可用 HBuilderX 公共测试证书**，否则取不到 Push Token）。
   - 在 AGC「增长 → 推送服务」点击开通 **Push Kit**。
   - 记录客户端公开标识 `HUAWEI_APP_ID`（用于 `AndroidManifest.xml` 的 `meta-data`）与服务端私有凭据（仅写进 `server/.env`，严禁提交 Git）：`HUAWEI_CLIENT_ID`、`HUAWEI_CLIENT_SECRET`、`HUAWEI_PROJECT_ID`。
   - **可省掉 `agconnect-services.json`**：使用带 `appId` 参数的 `HmsInstanceId.getInstance(ctx).getToken(appId, "HCM")` 配合 manifest `<meta-data>` 即可取 Token，无需引入 `agcp` 插件或管理 `agconnect-services.json` 文件。
2. **申请「通知消息自分类权益」**：
   - 路径：AGC → 增长 → 推送服务 → 配置 → 通知消息自分类权益 → 申请 **`DEVICE_REMINDER`（设备提醒，归属「服务与通讯」大类）**。
   - 原因：未通过自分类权益时，华为默认把消息归为「资讯营销类」（静默不响铃 + 每设备每天限 2~5 条）；通过 `DEVICE_REMINDER` 后无单日 2~5 条限制且默认响铃/震动/锁屏显示。
   - 联调期间可先在 `.env` 配 `HUAWEI_PUSH_TEST_MODE=true`（发 `"target_user_type": 1` 测试消息，单应用每日 500 条免普通频控）。

### 3.3 客户端设计（新增轻量 UTS 插件 `uts-hms-push`）
- **目录**：`uniapp/src/uni_modules/uts-hms-push/`
  - **`utssdk/app-android/config.json`（已查证支持）**：HBuilderX 4.36+ 原生支持自定义 `repositories`（本机实测版本 `5.38`），云端打包自动写入 Gradle `dependencyResolutionManagement`：
    ```json
    {
      "repositories": [
        { "url": "https://developer.huawei.com/repo/" }
      ],
      "dependencies": [
        "com.huawei.hms:push:6.12.0.300"
      ]
    }
    ```
    - **备选路径**：若云端访问华为 Maven 仓受阻，才退回将 `push` 及其传递依赖 `.aar` 放入 `utssdk/app-android/libs/`（因传递依赖较多、易冲突，首选远程 `repositories`）。
  - **`utssdk/app-android/AndroidManifest.xml`**：在 `<application>` 内声明：
    ```xml
    <meta-data
        android:name="com.huawei.hms.client.appid"
        android:value="appid=<你的华为AppID>" />
    ```
    （省掉 `agconnect-services.json`；`appid=` 前缀为 HMS SDK 强制要求。仅含公开 AppID，不含任何 `client_secret`。）
  - **`check-uts.mjs` 本地 classpath 扩展（必做前置）**：当前 [check-uts.mjs](uniapp/scripts/check-uts.mjs) 仅加载 HBuilderX 默认基座 jar，编译 `uts-hms-push` 会报 HMS 类 `Unresolved reference`。阶段二须同步增强 `check-uts.mjs`：支持从本地忽略目录（如 `uniapp/.uts-compile-libs/<pluginId>/`，加入 `.gitignore`）自动提取 `.jar` 与 `.aar` 内 `classes.jar` 拼入 `-cp`（**不要直接放进插件 `libs/`**，避免与 `config.json` 远程依赖重复打包冲突）。
  - `utssdk/app-android/index.uts`（遵循无 lambda 导出铁律，采用轮询模式）：
    - `initAndFetchToken(appId : string)`：后台线程调用 `HmsInstanceId.getInstance(ctx).getToken(appId, "HCM")`，写入内存缓存与状态（`idle / fetching / ok / error`）；非华为机（无 HMS Core）静默降级 `unavailable`，不影响启动。
    - `getPushTokenState()`：返回 `{ state, token, error }`。
  - `utssdk/app-ios/`：空桩。
- **业务层封装** `uniapp/src/utils/hmsPush.ts`（仅 `#ifdef APP-PLUS` 导入）：
  - 在登录/认领/启动且有有效家庭身份时异步触发取 Token，拿到新 Token 且与上次上报值不同时调用 `POST /api/baby/push-token` 上报给 `server/`；登出/退出家庭共享时由后端随会话吊销一并清除。

### 3.4 服务端设计（`server/`）

1. **环境变量（追加至 `server/.env.example`，均无默认值）**：
   ```env
   # ---- 华为 Push Kit 直连离线推送（穿透 App 强停，真实密钥仅放本地 .env）----
   HUAWEI_PUSH_ENABLED=false
   HUAWEI_CLIENT_ID=
   HUAWEI_CLIENT_SECRET=
   HUAWEI_PROJECT_ID=
   # 调试阶段设为 true 发送 target_user_type=1（每日 500 条免频控）；正式通过 DEVICE_REMINDER 权益后改 false
   HUAWEI_PUSH_TEST_MODE=false
   ```
2. **Token 存储与生命周期（`server/src/services/familyStore.js`）**：
   - 在现有 `owner` 会话列表与 `members` 列表项中新增可选字段 `pushTokens: { huawei?: { token, updatedAt } }`（存于已被 `.gitignore` 忽略的 `server/data/family.json`）。
   - 登出、改密踢旧会话、移除成员、解散家庭时，自动清理对应会话的 `hmsToken`，绝不给已吊销身份继续推送。
3. **REST 上报接口（`server/src/routes/baby.js`）**：
   - `POST /api/baby/push-token`（`familyGuard`，owner 与 member 均可上报自己当前会话的 Token）：
     - 入参：`{ vendor: 'huawei', token: string }`（长度与字符集校验，防注入）；
     - 绑定到 `req.auth` 当前 `familyToken` 所属会话。
   - `DELETE /api/baby/push-token`：本机关闭「推送通知」总闸或登出时主动解绑。
4. **华为 Push 客户端（新增 `server/src/services/huaweiPush.js`）**：
   - **OAuth 2.0 Token 缓存**：`POST https://oauth-login.cloud.huawei.com/oauth2/v3/token`（`grant_type=client_credentials`），按 `expires_in - 300s` 内存缓存 `access_token`，避免每次推送都重新换票；遇 HTTP 401/80200003 自动刷新重试一次。
   - **消息下发**（Android / EMUI / HarmonyOS 3~4 走 v1/v2 接口）：
     ```json
     {
       "validate_only": false,
       "message": {
         "android": {
           "category": "DEVICE_REMINDER",
           "urgency": "HIGH",
           "ttl": "60s",
           "notification": {
             "title": "宝宝哭了",
             "body": "检测到哭声，点开看看宝宝的状态",
             "channel_id": "baby_cry_alert_v2",
             "click_action": { "type": 3 }
           }
         },
         "token": ["<设备 HMS Push Token>"]
       }
     }
     ```
     - 若 `HUAWEI_PUSH_TEST_MODE=true`，在 `message.android` 下附加 `"target_user_type": 1`。
     - 注意 `channel_id: "baby_cry_alert_v2"` 复用原生壳已建好的高优先级长震动 + 闹钟流渠道，通知手感与本地告警完全统一；`click_action.type = 3` 表示点击通知直接打开 App 首页。
     - 若返回 `80300007`（Token 无效/过期），自动从 `familyStore` 剔除失效 Token。
   - **防双响联动策略与假在线窗口权衡（与阶段一协同）**：
     - 哭声触发时，查询 `ws/handler.js` 当前**活跃在线** App/壳连接对应的 `authToken` 集合；
     - **加严在线判定（压缩半开假在线窗口）**：服务端为每个 WS 连接记录 `ws.lastAliveAt`（建连、收到 `pong`、收到应用层 `ping` 时刷新）；仅当存在 `ws.readyState === OPEN && Date.now() - ws.lastAliveAt <= 35_000` 的连接时，才判定该会话“在线免发 HMS”（对应原生壳 25s `pingInterval` + 服务端 30s ping 清扫，把最坏半开窗口从 ~60s 压至 ≤35s）。
     - **显式接受的边界**：若手机恰好在 TCP 半开且距上次心跳未满 35s 的瞬间进入 `crying`，服务端仍视其在线而不发 HMS（明确接受此极短黑洞窗口；若网络随后恢复且仍在哭闹，壳 WS 重连 `init` 帧会立即补响；若不想接受该窗口、改走无条件双发 HMS，因系统 HMS 通知独立于应用进程，会导致 WS 在线时通知栏双响）。
     - 对所有不满足“活跃在线”的会话下发华为 Push Kit 离线推送（遵守设备级 `cryAlertEnabled` 总闸 + 60s 节流，调试台 `bypassThrottle` 可透传绕过并显示脱敏投递结果）。

---

## 4. 附录：路线 A（华为直连）vs 路线 B（UniPush 2.0）选型与定价对比

| 维度 | 路线 A：华为 Push Kit 直连（本方案采纳） | 路线 B：uni-app 官方 UniPush 2.0 |
|---|---|---|
| **个人开发者是否可用** | ✅ 可用（实名认证即可，未上架可测） | ✅ 可用（实名认证即可） |
| **费用 / 定价** | **0 元**（华为 Push Kit 免费） | **基本 0 元**：<br/>• UniPush 2.0 本体（个推+厂商通道）**完全免费**<br/>• 必须绑定 **uniCloud** 跑云函数/URL 化中转：每账号送 **2 个免费空间**（阿里云/支付宝云各 1 个）；超额按量付费约 **1 万次云函数 ~0.0133 元**（家庭监护用量几乎等于 0 元） |
| **依赖复杂度** | 零第三方云依赖，现有 Node.js `server/` 直连华为 | 必须额外维护一套 uniCloud 服务空间 + 云函数 URL 化转发 |
| **多品牌手机覆盖** | 仅覆盖华为/HMS 机型（其他品牌走原生壳 WS + `ntfy`） | 一套接入聚合华为/荣耀/小米/OPPO/vivo/APNs；**但小米/OPPO/vivo 正式离线通道仍要求应用上架或企业资质**，个人未上架自用通常还是只能跑通华为/荣耀/魅族 |
| **客户端开发量** | 需写 1 个极简 UTS 插件（~100 行）+ 重打自有证书基座 | 零原生编码（勾选模块 + 放 `agconnect-services.json`），但同样必须用自有证书打正式/自定义包 |

---

## 5. 实施与验收总览

### 阶段一验收（独立轻进程 + 自救）
- [ ] `cd uniapp && node scripts/check-uts.mjs uts-keepalive` 零报错，`pnpm run lint && pnpm run type-check` 通过
- [ ] 重打自定义基座，确认 `.dex` 中 6 个原生类（`KeepAliveService`、`BootReceiver`、`ShellWsListener`、`CtrlReceiver`、`KeepAliveReviveReceiver`、`KeepAliveJobService`）全部存在未被 tree-shake
- [ ] `adb shell ps -A | grep babycry` 可见主进程与 `:keepalive` 双进程，`:keepalive` 内存 < 35 MB
- [ ] 杀主进程不影响 `:keepalive` 秒收哭声；杀 `:keepalive` 后主进程 `isRunning()` 立刻回落 `false`
- [ ] 非强停划卡触发 `onTaskRemoved()` 拉回；关闭保活开关（含快启快停）后 `:keepalive` 干净退出且不再自动拉起
- [ ] 关闭保活开关后重启设备，`BootReceiver` 不复活 `KeepAliveService`（验证 `stop()` 无竞态回归）
- [ ] `start()` 后 1.5s 宽限窗口内查看设置页 / 守护页，不闪现「后台守护已中断」琥珀提示条

### 阶段二验收（路线 A：华为 Push Kit 直连）
- [ ] 华为 AGC 完成项目/应用创建、自有证书 SHA-256 配置、Push Kit 开通与 `DEVICE_REMINDER` 申请
- [ ] `uts-hms-push` 真机成功获取 HMS Push Token 并上报 `POST /api/baby/push-token`（非华为机静默降级）
- [ ] 华为手机在线时走原生壳 WS，不触发华为离线推送（零双响）
- [ ] 华为手机**被彻底强停（`stopped=true`、`pidof` 为空）**后，在 `/debug` 触发哭声，华为系统锁屏与通知栏正常弹出响铃告警，点击直达 App 首页
- [ ] 登出 / 改密 / 移出成员后，对应会话 `hmsToken` 被清理且不再收到推送；`server/.env.example` 与日志无任何密钥/Token 泄露
