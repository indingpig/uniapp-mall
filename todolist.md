# TODO

> 2026-09-30 整理,依据:设计规范 v1.1(`uniapp/disign/`)逐屏核对 + 本轮开发发现的工程债。
> 2026-11-09 更新:信号条 RSSI 完成;样式体系收编(AppButton/原子类/色源真值);新增若干工程债。
> 2026-12-04 更新:OTA 完成回写(改进点 4.3);哭声推送三层方案施工完成、剩部署与真机联调;版本号注入落地(改进点 8 残留收窄)。
> 规范文件可能被并行更新,动手前先重读对应章节。
> 产品能力视角的路线图见 `todo-产品.md`:那边管「做什么、做到什么算成」,本文件管施工细节。

## 高优先级:设计稿缺口(v1.1 范围内)

- [x] **首页·监听中态(设计稿 09)** — UI 壳完成(2026-09-30):徽章/停止监听/播放说明/间距例外
  - ~~剩余:音频流播放链路(WS PCM → 手机扬声器)~~ 砍掉(2026-12-04:远程实时收听不做,决策与护栏留档见 `todo-产品.md`「明确不做」;监听中态的播放说明文案待改指事件音频回放)
- [x] **首页·设备离线态完整变体(设计稿 07)** — 完成(2026-09-30):横幅/灰脸变体/重连按钮/事件卡空态/快捷操作禁用
  - ~~剩余:真实重连次数待设备侧上报~~ 已接真值(2026-11-30,改进点 8 遥测 `wifiGetReconnectCount()`)
- [x] **信号条 RSSI 分档(规范 13.2)** — 完成(2026-11-09):配对页 `signalLevel()` 四档点亮
  - 映射 ≥-60→4 / ≥-70→3 / ≥-80→2 / 其余→1;扫描列表本身无「断连」态,0 格场景不存在

## 中优先级:跨端链路

- [ ] **WiFi 弧线分档** — **三端管道已通(2026-11-30)**:固件 deviceInfo 建连上报 rssi → server `/api/baby/device` 返回 rssi+signalStrength 格数 → 设备详情页已展示真值;**残留**:首页 WiFi 图标仍为二态(wifi-signal/wifi-off,`home/index.vue:825`),未接 RSSI 分档

## 服务端数据层(2026-11-10 全量代码复核新增,待排期)

> 本轮复核「关注的问题」1 / 2 / 5,均属服务端或固件数据链路,改动面较大或需先定口径,按用户要求记录、以后解决。

- [ ] **复核问题 1:历史缓冲区上限让周/月统计与今日事件几乎恒空** — `dataStore.js` `MAX_HISTORY=500`,设备 500ms 一条 ≈ 只留最近 4 分钟;但统计页按 7 天/自然月请求、首页「今日事件」也走 `/api/history`。先定口径:按天分桶落盘(重启不再丢)或把 UI 收窄成「最近 N 分钟」,再动存储
- [ ] **复核问题 2:`/api/history` 分页失效** — `routes/history.js` 先 `getRecent(pageSize)` 再对结果切片,`total` 恒 ≤ `pageSize`、`page=2` 恒返回空数组;应先取全量再切片(或 `getRecent` 加 offset)。改动小,可与问题 1 一起做
- [ ] **复核附带发现:`/api/stats/hourly` 跨天累加** — `hourlyStats` 只按小时为键,进程常开跨天后不同日期的同一小时混算

## 待真机验证与拍板(2026-12-04 迁入,原 `20261130-todolist.md` 与 wifi-switching 方案残留)

- [ ] **静噪门槛**(误报根因,待拍板):固件加「srcRms 低于阈值不上报 label」——11-30 串口实证静音环境 `speach (100.0%) srcRms=47~64`,阈值建议先 50 真机调(一行改动+重烧)
- [ ] **Wi-Fi 切换韧性分支补测**(代码已上,随手验):
  - 错密码提交 → 行内报错 + BLE 断开后自动回滚连回旧网(wifi-switching 方案场景 C,防变砖)
  - 错令牌走 AUTO 窗 → `auth_required` 引导展开高级设置
  - 带板子回 a-vscode 覆盖区 → 上电 3~5s 自动连回(凭据库槽 1 在位)
- [ ] **App 端残留场景**:「稍后再说」留在配对页再提交(paired 残留修复)真机过一遍
- [ ] **Mac 机 `platformio_override.ini`**:照 example 指向本地 pioarduino 平台(否则主环境编译去下 URL)

## 低优先级:工程卫生(碎片时间)

- [x] 推送远端 — 全部本地提交已同步(2026-11-10 拉取确认,origin/master 已含)
- [x] **配对页五项修复真机回归** — 通过(2026-11-11 真机联调):连接中反馈/步骤条横杠/其他网络弹框/遮罩压暗顶栏/无溢出变形,五项全部正常(⑤超时分层提示因配网一次成功未触发,归入待验证清单「拒绝配对 20s 超时」,2026-12-04 自 todo-配网安全 迁入)
- [ ] `<route>` 块废弃警告 → 迁移到 `definePage()`(uni-pages 下个版本移除,不急)
- [ ] 首页快捷操作按钮(监听/静音提醒)收编 `AppButton` — 含 muted/禁用变体逐态迁移,2026-11-09 样式收编时刻意跳过(状态多,风险大)
- [ ] `colors.ts` 的 `zone1-3` 与 `babyStatus.ts` `VOLUME_ZONES` 双源合一 — 现两处注释互指,改动需两边同步。**2026-11-10 部分推进**:`VOLUME_ZONES` 已改为引用 `colors.primary/amber/danger/zone1-3`,不再自带 hex;剩余重复仅为 `colors.ts` 与 `uni.scss` 的 `$volume-zone-*` 两份值(SCSS 与 TS 天然无法互引,只能靠注释互指)
- [ ] **`pinia` 依赖未移除** — 2026-11-10 清空死 store 后 `main.ts` 已不再创建 Pinia 实例,业务代码零引用;`package.json` 的 `pinia` / `vue-demi` 依赖与 `pnpm-workspace.yaml` 的 allowBuilds 条目仍留着,删除需改锁文件,下次装依赖时一并处理
- [ ] **小程序端 darkmode 未落地** — `manifest.config.ts` 的 `mp-weixin.darkmode` / `h5.darkmode` 为 true 且 `theme.json` 已配深色值,但页面内无 `prefers-color-scheme` 适配,深色下仅原生底变而内容仍是浅色奶油卡(README 已按实况改写)

### 2026-11-10 清理留档

- [x] 死组件清理 — 删除 7 个零引用组件(`BabyStatusCard` / `EventItem` / `GroupCard` / `Pill` / `VolumeBar` / `BaseIcon` / `Cell` / `IconCircle` / `SwitchRow` 及其相互依赖闭包),`components.d.ts` 由构建重生成
- [x] 死 store 与死跳转 — 删 `src/stores/`(counter/user + Pinia 接线);`interceptor.ts` 去掉指向已不存在 `pages/login/index` 的 401 分支与 token 注入;`cache.ts` 删 `TOKEN`/`USER_INFO`
- [x] 色源统一(问题 7) — `App.vue` 页面底色 `#f4ede0`→`$color-bg`(`#F4EDE1`,原值差 1 通道)、正文色→`$color-text-primary`;`theme.json` 从商城橙 `#ff6b00` 换成监护器色板;`pages.config.ts` tabBar 选中色 `#7ea279`→`#7BA05B`;首页/设置/配对/统计/采集/5 个组件里约 40 处 hex 全部收进 token;`babyStatus.ts` 15 处 hex 改走 `colors.ts`;新增 `$color-white`/`$color-disabled`/`$color-mask`/`$shadow-card`/`$shadow-tabbar`/`$color-dev-terminal-*` 等 token 并确认各有使用者(无死抽象);SCSS 与 TS 双份值已逐条比对一致

## 配网与设备管理(自 `配网与设备管理改进方案.md` 迁入,2026-11-10 删档)

> 原文档 2026-11-04 对照小米/涂鸦/Matter/HomeKit 制定(9 个改进点),迁移时已对照代码复核,
> 已完成项不列:4.2 恢复出厂(BOOT 长按 10s,实测通过)、2 的轻量部分(配对窗口 + Just Works 加密)。
> 阶段策略:先做设备/App 单侧能力(阶段一) → 测试服 ~100 行参照实现(阶段二) → 真服务端按契约重写(阶段三)。

- [x] **改进点 5:WiFi 掉线自动重连**(实施顺序第 1,高频缺口) — 代码完成并上板(2026-11-11);**2026-11-30 整体重构**:原「单凭据退避直连」状态机升级为多凭据 MRU 状态机(掉线→后台扫描→命中择优选连),退避序列保留且封顶档转入扫描巡检;`wifiGetReconnectCount()` 供改进点 8 遥测。⚠️ 附带根因教训:必须 `WiFi.setAutoReconnect(false)`,否则库级自动重连与状态机打架导致所有扫描永久失败(详见 AGENTS.md arduino 节)
- [x] **改进点 1:扫描用 Service UUID 过滤**(实施顺序第 1) — 完成(2026-11-11 **真机验证通过**:配网扫描命中设备全流程走通)
  - `useBLE.ts` `services: [BLE_SERVICE_UUID]`;固件广播已带该 UUID(`ble_provision.cpp` addServiceUUID + scan response),H5 mock 不受影响(mock 只按 namePrefix 过滤)
- [x] **改进点 3+7 剩余:写入口 URL 校验收敛**(实施顺序第 2) — 完成(2026-11-11 **真机验证通过**:关窗时 `not_allowed`;开窗时非法协议/超长/内部空格/缺参四分支全拦,合法写入放行)
  - 新增 `server_url.h`(header-only,免改 platformio src_filter,两处共用):`ws://`/`wss://` 前缀 + 长度 ≤96 + 去空白 + host 非空
  - BLE ServerURL 拒非法值并回报新状态码 `error:server_url`(App 有 `error:*` 通用兜底提示);`/setserver` 加门槛「未配网态或配网窗口期才开放」(复用 `wifiHasSavedCredentials()`+`bleProvisionIsEnabled()`,无需新接口),非法值回 `bad_url`、已配网关窗拒 `not_allowed`
  - **附带修复(2026-11-11 真机抓到)**:已配网设备开机未关窗 —— `s_enabled` 默认 true,原逻辑只对出厂态开窗、已配网态等 `server_connected` 才关窗,server 连不上时 BLE 写入口/广播无限期敞开(且 `/setserver` 门控被 `IsEnabled()==true` 架空);现开机即按出厂/已配网分流关窗
- [x] **改进点 4.3:OTA** — **完成(2026-12-01,U1+U2+U3 全落地并真机验收,施工计划随 2026-12-04 文档清理归档 git 历史)**:双槽分区就绪(2026-11-20)+固件刷写引擎(专用 16KB 栈任务+纯软件 SHA-256 校验翻槽+失败码补报+失败不重开免令牌 BLE 窗)+server manifest 校验/触发接口/令牌流式下载+App 设备详情更新条→进度闭环+`publish-firmware.mjs` 一键发版(版本号经 `-DFW_VERSION` 注入)。真机实证:公网 https OTA 两轮 A/B 槽交替成功、篡改 sha256 拒绝翻槽自恢复、1.0.0→1.0.4 真实发版。**验收遗留**:50% 拔电测试 + App 更新条→升级 UI 全流程(需发更高版本制造更新条)
- [ ] **改进点 4.1:SoftAP 降级配网** — BLE 不可用(手机不支持/权限)时兜底;可搬 `audio_app` 的 AP+Web 配网(`http://192.168.4.1/config`),极简替代是给 `/setserver` 配 AP 模式;SmartConfig 已淘汰勿用
- [x] **ServerLink 死链检测(2026-11-10 真机新发现)** — 完成(2026-11-11 **真机端到端验证通过**):对抗 TCP 半开黑洞,根治 App 周期性误判离线
  - 固件每 10s 发一帧 WS ping(server ws 库自动回 pong),30s 未收到服务端任何字节判死链主动断开走重连(`SERVER_PING_MS`/`SERVER_DEAD_LINK_MS`);验证:SIGSTOP 暂停 node → 30s 触发 → 3s 重试 → 恢复后 1s 重连,正常链路 2min+ 零误报
  - 首版误报教训:活性刷新必须在 `wsProcessIncoming` **之前**(帧被消费后 available() 恒为 0);WSL 编译+Windows esptool 烧录路线见 `交接-README.md` §4(2026-12-04 迁入)
- [x] **改进点 8:设备信息/遥测上报** — **大头完成(2026-11-30)**:ServerLink 建连即上报 `deviceInfo {ssid,ip,rssi}`(server_link.cpp `sendDeviceInfo`,JSON 转义防注入),server 存档并经 `GET /api/baby/device` 出真数据(设备详情 WiFi/IP/信号已展示);掉线横幅「已尝试 N 次」接 `wifiGetReconnectCount()` 真计数;配网态 BLE DeviceInfo(name/has_wifi)在 wifi_connected 时刷新供采集页自动取址
  - 残留收窄(2026-12-04 核对):版本号已随 OTA 构建注入解决(`config.h` `FW_VERSION` 默认 1.0.0,发版脚本 `-DFW_VERSION` 注入,`ble_provision.cpp:627` 与 server_link deviceInfo 均已引用);仅剩 uptime_s/heap_free 字段未加
- [x] **改进点 6:服务端设备身份认证** — 完成(2026-11-26 上线,2026-11-30 随白名单/cut-over 收口):设备令牌 TOFU(配网时 App 经 BLE 写入 NVS,WS 握手期校验,拒绝在 101 前完成防「假成功」);cmd 下行白名单(listen_on/off + **open_provision**);握手 401 分层提示(server_auth → 配对页引导重填 DEVICE_TOKEN)。真机实证:无/错 token 被拒、真设备断线重连正常
- [ ] **改进点 9.1:server 补 deviceOnline/deviceOffline 广播**(成本极小,可提前) — 设备 WS open/close 时推给 App,离线态从 detector 15s 看门狗「猜」变「通知」(README TODO「连接/断连状态同步」欠账)
- [ ] **改进点 2 剩余:Passkey / WiFiProv 级配网认证**(先出方案评审) — 现有窗口+Just Works 兜底,家庭场景够用,产品化再上高级认证
- [ ] ~~改进点 9.3 多设备~~ **砍掉**(2026-11-10 决策:不做多设备,家庭共享走单设备多观众,见 v1.2「家庭共享」节) — 9.2 owner_token 绑定模型同步降级为可选:家人手机无需配对、直连 server 观看即可,设备所有权由 BLE 配网窗口(物理存在)兜底;解绑/换绑等产品化阶段再评估
- [x] **App「删除设备」入口**(2026-11-11 实现) — **真机验证通过(2026-11-12 凌晨)**:设备详情弹框→删除→重配网→恢复出厂(BOOT 10s)→重新配对全流程走通;顺带验证配网页新默认 URL(`.env.development` 改 LAN IP,Windows 检出本机改动未提交)与写前 URL 校验(提交 `32d1e28`)生效
  - 设置页设备卡点击 → 设备详情弹框(连接状态/供电方式/红色删除 CTA/恢复出厂引导文案),删除走 `uni.showModal` 二次确认;`storage.clearPairingRecords()` 清 `PAIRED_DEVICE`+`PAIRED_SERVER_URL`,各页 onShow 重读 `hasLocalPairing()` 自动回空态/占位态(删除时连地址一起清,语义彻底;代价=重配网时无预填,归入下方「配网页默认服务器 URL」项)
  - **顺带修复死路**:首页「加入家庭监护」App 端原只有扫码入口,删除后本机二维码入口(设置页家庭共享节)已隐藏,会被逼进「必须重新配网才能回来」——补 ActionSheet 双入口(扫码/手填地址)
  - 设置页弹框样式抽页内 mixin(`modal-mask`/`modal-card`),share/device 两弹框复用;配对页第三处同款弹框留待样式收编统一
- [ ] **阶段二配套:产出 `PROTOCOL.md`** — 消息类型/token 位置/遥测字段固化成契约文档,作为测试服与真服之间的兼容承诺

### 四个契约决策(现在锁死,真服务端立项前不变)

| 决策 | 定什么 |
|------|--------|
| 设备身份 | `device_id`(沿用 MAC 尾号)+ `device_secret`(配网时 App 下发、存 NVS) |
| 认证语义 | token 走 TOFU:首连登记、不一致即拒绝;字段位置不变前提下真服可收紧为预注册,固件零改动 |
| TLS 路径 | `server_link.cpp` 是手写 RFC6455 over WiFiClient,换 `WiFiClientSecure` 只动传输层、帧协议不动,wss 不是返工点 |
| URL 校验 | 校验函数从第一天就放行 `wss://` 前缀,服务端升级 wss 时设备只改配网 URL |

## 规范排期后的(v1.2,勿提前做)

灵敏度阈值二级页(3 段滑杆)、消息中心、夜间模式、隐私说明页、小程序端启用。

> **「多设备 vs 单设备」决策已定(2026-11-10):不做多设备,做家庭共享(单设备多观众)** ——
> 给家里人(如爷爷奶奶)用,及时知道孩子是否哭泣。拆解见下「家庭共享」节。

- [ ] **家庭共享:单设备多观众(2026-11-10 决策落地拆解)**
  - [x] 加入机制(方案一 MVP)已实现(工作区,2026-11-10):App 空态「加入家庭监护」(App 扫码/非 App 手填)+设置页「分享给家人」**二维码弹框**(uqrcodejs 生成,遮罩白卡对齐配对页规范,含复制地址);`utils/server.ts` 单一地址解析(配对/加入地址优先,env 兜底,WS+REST 同源),useBabyMonitor 暴露 `reconnect()`;lint/type-check 零错,H5 全流程冒烟通过(加入→空态切正常页→离线态渲染→分享弹框+QR 渲染);设置页设备卡未配对占位态+未配对时家庭共享节整体隐藏(`hasLocalPairing()` 统一口径,storage.ts);join 密钥留后续
  - [x] 实时分发免开发:server `broadcastToApps` 本就广播给全部 app 连接,多观众天然支持(H5 单端已验,双端同屏待同网实测)
  - [ ] **哭声推送通知(核心诉求)** — **四层方案全链路验收通过(2026-12-04)**(方案:`方案-壳轮询哭声提醒.md`+`方案-uts-keepalive独立进程与防杀优化.md`,验收清单:`待验证清单-2026-12-02.md` E 节)
    - ✅ 已落地:壳原生 WS 秒级推送(uts-keepalive `:keepalive` 独立进程+哨兵门控+Job 巡检,杀主进程存活)→ 壳 30s 轮询兜底(stale-only,WS 活时静默)→ ntfy 自托管兜底(server2 已部署)→ HMS Push Kit 离线推送(穿透强停,server 传输层/分发门控/Token 生命周期 + uts-hms-push 插件,测试 147/147 绿,已提交至 `117f058`)
    - ✅ HMS 全链路验收(2026-12-04,生产 server2):自定义基座(含 uts-hms-push)云端打包成功并解包五项验证(P30 实装);P30 真机 Token 获取上报成功(114 字符落 family.json);四项端到端全绿——在线防双响/强停 50s 离线下发 `sent`+通知到达/60s 节流 `skipped_throttled`/总闸解绑清 token。踩坑已记:① getToken `907135700` 真凶=HMS Core 本地负缓存(AGC 指纹/服务开通/网络全对也白搭),设置清 HMS Core 缓存即愈;② `HUAWEI_PUSH_TEST_MODE=true` 的测试消息只投递「AGC 登记的测试设备」,未登记设备云端 `sent` 但静默丢弃——已切 `TEST_MODE=false` 走普通通道(每日 5 条,验收够用)
    - ⬜ 剩余:阶段一 P30 手测 4 项(划卡拉回/快启快停/关开关重启不复活/1.5s 宽限不闪琥珀条);ntfy 手机订阅(topic 查 server2 env,等同密码不入文档)——~~DEVICE_REMINDER 权益~~已通过并复测(2026-12-04,权益后首条 sent+通知到达,每日限额解除);~~ntfy 400~~已修复(priority 数字化,见 notify.js 与交接-README)
  - [x] 远程访问 — 完成(2026-11-30 割接):server 部署 VPS(systemd 降权+Caddy+CF,生产域名 wss),设备与 App 全流程真机验证(详见 `todo-产品.md` P0-3)
  - [x] server 24h 常驻形态 — 完成(同上,VPS systemd 常驻,dev Mac 不再承担)
- [ ] **真实设备身份与注册表(三端)** — **部分完成(2026-11-30,即改进点 8)**:固件建连上报 deviceInfo(SSID/IP/RSSI/FW_VERSION)、server 存档并经 `/api/baby/device` 出真数据已落地。2026-11-09 旧现状留档:server `routes/baby.js /device` 的 name 仍硬编码「ESP32 婴儿监护器」(2026-12-04 核对),`ws/handler.js` 单槽位(`esp32Client`)、身份=URL 含 'esp32'、无设备列表——单设备决策下可接受;配对产物仍只有设备 NVS 凭据 + 手机本地 `PAIRED_DEVICE`(仅名字)
  - ~~衔接多设备决策~~ → 决策已定,按**单设备**收敛:不做设备列表
  - 设备:~~WS 握手时上报真实身份~~ 完成(2026-11-30 deviceInfo 建连上报)
  - server:~~维护注册表~~ 部分完成(deviceInfo 存档 + `/device` 网络字段真值;设备名/注册表仍硬编码+单槽位,单设备决策下低优)
  - App:~~渲染真数据~~ 部分完成(设备详情 WiFi/IP/信号真值已展示;`PAIRED_DEVICE` 重装后从 server 自动恢复未做,家人手机填 server 地址即可观看已可用)
  - 方案细化已迁入本文件上方「配网与设备管理」节(原文档 2026-11-10 删档)

## 已修复留档

- [x] 商城模板残留死页面 cart/category/mine — 删除（`d946b54`）；pages.json 里三条 `#ifdef APP || H5` 手动条目一并清掉（uni-pages 会合并保留旧条目，删源文件不够）
- [x] type-check 9 个历史错误 — 清零（`b83b59e`）：新增 `src/types/bin-bluetooth.d.ts`（以 interface.uts 为真值源）与 `src/shime-uni.d.ts`；useBLE/ble-test 删 H5 本地 declare 占位块（vue-tsc 不处理条件编译，两分支声明同时可见会冲突），H5 运行时仍走 mock 全局兜底；`scope.bluetooth` 权限键用 Record 断言绕过插件类型缺口
- [x] 电池字段处置 — 落地（`3bb5622`）：设置页「电量 X%」→「充电宝供电」，DeviceData.batteryPercent 废弃，server 去硬编码 85
- [x] `.gitattributes` 统一行尾符（`39c2618`，* text=auto eol=lf，bat/ps1/cmd 保持 CRLF，图片字体证书 binary）

- [x] 设备重置后首连成功进配对页但跳回扫描页 — 修复(2026-11-09 重设计 `30dd3a9`):phase 状态机 wifi/pairing/done 不回退扫描态(状态互斥),掉线切 `deviceLost` 灰态条;同日真机全程配网未复现
- [x] 重新配网后 ServerLink 一直拨旧服务器地址(App 配网超时) — 修复(`132f848`):wifi_connected 每次触发无条件 `serverLinkStart()` 重读 NVS;真机端到端验证通过
