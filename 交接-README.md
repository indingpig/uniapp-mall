# 交接：接手入口（常青版）

> **用途**：新会话「从这里开始」——现状、下一步、挂账、排障与环境速查、文档索引。
> 本文档**随进度持续更新**（2026-11-28 全天收口后更新）。
> 已收口的历史交接文档已于 2026-11-28 删除归档（git 历史可找回）；结论蒸馏进本文与 AGENTS.md。
> ⚠️ 本文 IP/令牌均为占位符，安全约束见 AGENTS.md。

## 0. 三十秒看懂现状（2026-11-28 快照，未续写；最新进度以 `todo-产品.md` 与 `todolist.md` 为准——11-30 已割接生产 VPS + wss，12-01~03 OTA / 壳推送 / HMS 陆续落地）

| 维度 | 状态 |
|---|---|
| 代码仓库 | 🟢 4 笔分类提交已推送（`556eda7` 固件 / `bf183e5` server / `ebfe59d` uniapp / `c7b25ef` docs） |
| server | 🟢 **新错误契约已部署**（14:34 重启）：JSON 404、401 带业务码、WS 握手期 401；`NODE_ENV=production` 已进 .env；三项契约抽查全过 |
| **真机验证鉴权** | 🟢 **主线闭环（16:44）**：四项凭据齐写 → `Device token stored (len=64)` → `[ServerLink] connected` → 服务端 `[WS] esp32 connected` → App 认领 owner → `[WS] app connected (total: 2)`，Detector 状态机实时运转 |
| 固件 | 🟢 双修复已烧录：①createService 句柄上限 15→24（令牌特征值此前被协议栈**静默丢弃**——当天最大坑，见 §3）②服务表版本驱动蓝牙身份地址（表变则换地址，逼手机重新发现） |
| App | 🟢 全局 401 收敛、无身份门禁、认领引导条、server_auth 指引；解除配对自愈已回退（基于误判，见 §3） |
| 服务器 SSH | 🟢 **已加固**（passwordauthentication no / permitrootlogin no，fail2ban） |
| 传输加密 | 🔴 全程明文 HTTP —— 等换海外服务器 + 域名再做 |
| 服务器寿命 | ⏳ **约 2026-12-14 到期**，到期换国外机（届时一次性做 TLS + 域名） |

## 1. 下一步（按优先级）

主线（真机验证鉴权）已闭环，无阻塞项：

### ✅ 已收口（原 §1 主线，2026-12-04 核销）

- ~~登录 / 注册 + 手机白名单~~ —— 已上线（2026-11-29~12-01，生产可用；原方案文档随 12-04 文档清理归档 git 历史，接口契约以《方案-接口状态码与业务码设计.md》为准）
- ~~换海外服务器~~ —— 完成（2026-11-30 割接 `<server-alias>`：Caddy + CF + wss + systemd 降权；旧腾讯云 12-14 到期退役，**勿再误部署**）

> 注：原「🎯 待收尾：OTA 1.0.5 待装机（板子仍在 1.0.4）」小节已删除——固件早已装机，
> 且后续经局域网直推通道迭代到 1.0.11+，该表述与文末「已收口」矛盾（2026-12-05 清理）。

### 🟢 长期挂账（非阻塞）

| # | 项 | 说明 |
|---|---|---|
| 1 | episode 聚合推送 | `notify.js` 无分段聚合，哭 10 分钟推多条 ntfy（评审 P1-1） |
| 3 | 后台保活链路真机收尾 | 壳 WS/壳轮询/ntfy/HMS 离线推送四层验收通过（2026-12-04，todolist.md「哭声推送通知」节）；剩 DEVICE_REMINDER 权益申请 + 阶段一手测 4 项 + ntfy 手机订阅 |
| 4 | 旧录音微窟窿 | 11-24 前录的长音频带 0.4% 嗅探缺口 |
| 5 | 鸿蒙端缺口 | `uts-keepalive` / `uts-wavrec` 无 `app-harmony` 实现 |
| 6 | 401 客户端文案分层 | 「网络不通 vs 身份失效」提示区分；规则精神：认证失败走 403 业务码**绝不用 401**（见《方案-接口状态码与业务码设计.md》，原方案文档已清理） |
| 7 | 固件稳态堆内存偏紧（11-19 实证） | 长稳 `[Heap] listening` free=35340 **min=8512**，349 帧 `run_classifier` 出现 1 次 `failed to allocate tensor arena`（大声事件与 WS 活动叠加的瞬时高峰，次帧自愈，~0.3% 单帧丢失、哭声检测最坏延迟 1s）。三条内存杠杆按代价排序（均未实施）：①EI arena 预分配（库内 malloc/free 无干净钩子，难）②BLE deinit（释放 ~50K，但采集页 BLE 读 DeviceInfo 依赖它，需先把采集寻址改走 server API 下发设备 IP）③`WS_RING_SECONDS` 2→1（省 32K，采集推流更易 lost）。**触发线：连续 arena 失败或 min <5K 再动手；期间 30s [Heap] 巡检持续观察** |

- 紧急恢复后门：服务器 `.env` 加 `AUTH_MODE=off` 重启（用完改回 enforce）

> 注：本节原有一份重复的「换国外服务器 + 长期挂账」块（复制残留），2026-12-04 随文档清理一并去重。

## 2. 已被推翻的旧结论（别按老方案做）

| 旧结论 | 为什么错了 | 现在怎么做 |
|---|---|---|
| 「安全组限制家里出口 IP」 | 家宽 IP 会变 | 只能靠 token 鉴权 |
| 「Nginx 特定路径保护」 | 固件剥路径，永远打 `/ws` | 路径混淆无效；鉴权已在握手期 |
| 「家里放斐讯 N1 做服务器」 | 无稳定公网入口 | 云服务器 |

## 3. 排障速查（血泪浓缩；证据链详版在 git 历史交接文档里）

### 设备/App「连不上」：先分清三条链路

```
[板子] --WS--> [server]    ← 链路 A（配对成功只证明这条）
[App]  --WS--> [server]    ← 链路 B（App 自己连 server）
[App]  --REST--> [server]  ← 链路 C（轮询兜底）
```

- 别只看 `/api/baby/status` 返回在线——那只反映板子（链路 A）
- 查手机端：`lsof -nP -iTCP:3001 | grep <手机IP>`；`adb logcat` grep `ConnectException`
- 快速恢复：`adb shell am force-stop com.sheldon.babycry`

### 在线状态语义（监护场景特有）

- server 是唯一裁判（WS 在 + 30s isAlive 清扫）；App 双通道取数 + 新鲜度哨兵 `lastDataOkAt`（15s 无真值显形 offline）
- **App 显形离线 = 「无法证实在线」**，监护场景保守报离线是正确取舍
- 病根模式：**失败分支静默保留旧数据**。新代码「轮询在跑但全失败」必须显式置离线；请求层已统一非 2xx/业务码 reject，空 `catch(() => {})` 是禁区

### BLE 配对：句柄上限、缓存与写入顺序（2026-11-28 全天血泪，结论以本节为准）

- **「手机发现不到某特征值」的第一嫌疑是固件服务句柄上限**：框架 `createService` 默认只给 15 个
  属性句柄，超限的特征值被协议栈**静默丢弃**——不报错、不注册，手机发现不到，板子侧
  `getHandle()` 恒为 0。修法：`createService(uuid, BLE_SERVICE_NUM_HANDLES)` 显式给够
  （现值 24），启动自检 `[BLE] GATT table (board side)` 会打印全部句柄并对缺项报错。
  **判别口诀：先看板子侧这张表，再看手机发现清单**——缺项在板子侧是固件问题，两边都有
  而只有手机缺才是手机缓存问题。别像我今天那样先怀疑手机缓存，绕了一大圈
- **Android 对已绑定设备的 GATT 缓存极其顽固（EMUI 实证）**：手机有旧绑定时不重新发现服务，
  **关开蓝牙 / 删蓝牙 App 数据 / 解除配对 / 板子恢复出厂+重新配对，全都刷不掉**；换手机也
  可能踩。可靠解 = 固件侧已落地：`BLE_GATT_TABLE_VERSION` 版本一变，板子换确定性派生的
  静态随机地址（`applyBleIdentity`），手机对新地址只能全新发现。**以后增删特征值：改表 +
  版本号 +1，两件事一起做**
- 新特征值一律 append 到服务表末尾（别插中间平移句柄——早上还实证过旧缓存写错属性）
- **固件重刷 / GATT 表变更后出现诡异写入**（URL 特征收到密码值、SSID 写入缺席等灵异现象）：
  先删手机侧配对记录（bond）强制重新配对，再查代码——手机缓存的句柄表失真是第一嫌疑（2026-11-12 实录）
- 配网四写顺序：SSID → Password → **Device Token** → Server URL（固件把收到 URL 当凭据齐全的触发点）
- 板子报 `error:server_auth` = 令牌被 server 握手期拒绝（已停止重连）→ 查高级设置 DEVICE_TOKEN
  与服务器 `.env`；重配对或重启恢复。`error:ssid` = SSID 非法（App 写错特征值的防御线）
- **教训：静默失败最耗人**。今天整天 = 特征值被静默丢弃（无报错）+ 手机缓存静默沿用（无报错）
  叠加，靠「板子侧主动打印真实 GATT 表」才一次定位。以后固件任何注册动作，启动自检直接打印结果

### 采集对账

```bash
adb shell ls -la /storage/emulated/0/Android/data/com.sheldon.babycry/files/BabyCry/
# 样本数 = (字节 - 44) / 2；秒 = 样本数 / 16000
```

判据：`44 + 样本数×2 == 字节数`；固件 done 样本数 = 页面收到数 = 文件样本数三方一致。

### server 数据 / 家庭重置

- 删 `server/data/family.json` = 重置家庭注册表（各手机重新认领/加入）
- server 改路由/服务后**必须重启进程**；改完先跑 `cd server && pnpm test`（契约测试 15 例）

## 4. 环境速查（本机踩过的坑）

### Mac 本机

- pio 未进 PATH：`~/.platformio/penv/bin/pio`；板子烧录+日志走 USB2 原生口（USB1/CH343 口 C-to-C 不供电）
- **烧录前先停串口监听进程**（占着 /dev/cu.usbmodem* 会让 upload 失败）；pyserial 直读且 open 后立即 `dtr=False`；系统 python 无 pyserial，用 `~/.platformio/penv/bin/python`
- HBuilderX 空闲 10 分钟+ 后首推必僵：先重启再推；cli 命令**不接管道**（`| tail`/grep 会缓冲）
- zsh 会话丢 PATH：`export NVM_DIR && . "$NVM_DIR/nvm.sh"` + `PNPM_HOME=/Users/sheldon/Library/pnpm`

### GitHub 推送中继（全通道被 reset 时，2026-11-28 实证）

Mac 对 GitHub 的 SSH:22 / SSH:443 / HTTPS 同时被 reset 时（gh 未装、无本地代理），走云服务器中继：

```bash
# /tmp/git-ssh-relay.sh（易失，重建法）——外跳 nc 管道不依赖 sshd 转发权限
# ssh -i ~/.ssh/id_rsa -o IdentitiesOnly=yes \
#   -o ProxyCommand="ssh -i ~/.ssh/id_ed25519_babycry -p <SSH_PORT> ubuntu@<SERVER_IP> nc ssh.github.com 443" "$@"
GIT_SSH_COMMAND=/tmp/git-ssh-relay.sh git push "ssh://git@ssh.github.com:443/indingpig/uniapp-mall.git" wsl_babycry
```

- 钥匙映射（`~/.ssh/config` 有 alias）：GitHub indingpig 账号 = `id_rsa`（`github.com-indingpig`）；服务器 = `id_ed25519_babycry`（alias `<old-server-alias>`）
- `ssh.github.com:443` 主机钥匙已核验入 known_hosts（与 github.com 同钥，SHA256:+DiY3wvv…）
- 服务器 `git pull` 遇 TLS 重置：`git -c url.https://gh-proxy.com/https://github.com/.insteadOf=https://github.com/ pull`

### 云打包（UTS 插件改动后必须，JS 热推对原生无效）

```bash
/Applications/HBuilderX.app/Contents/MacOS/cli pack \
  --project <uniapp 绝对路径> --platform android --iscustom true \
  --android.packagename com.sheldon.babycry --android.androidpacktype 0 \
  --android.certalias babycry \
  --android.certfile ~/.keystores/babycry.keystore \
  --android.certpassword "$(cat ~/.keystores/babycry.password)" \
  --android.storepassword "$(cat ~/.keystores/babycry.password)"
```

- **改完 UTS 插件先本地自查**：`cd uniapp && node scripts/check-uts.mjs`；产物命名 `baby-monitor_v<版本>_<yyyymmdd>.apk` 入 `unpackage/release/android/`

### server 运维（2026-11-30 起生产 = `<server-alias>`；旧腾讯云 `<old-server-alias>` 12-14 到期退役，**勿再误部署**）

```bash
ssh <server-alias>            # <HOST_PROVIDER>，root 直登无 sudo，SSH 端口 <SSH_PORT>（~/.ssh/config alias）
systemctl status babycry / journalctl -u babycry -f
# 发版 = 拷贝式（git archive → 解包 <DEPLOY_DIR>），非 git pull：
#   1) 先备份：cp -r <DEPLOY_DIR> <DEPLOY_DIR>/../backup/server-<ts>
#   2) git archive HEAD | ssh -p <SSH_PORT> <server-alias> 'tar -x -C <DEPLOY_DIR>'
#   3) 有依赖变化才 pnpm install；随后 cd <DEPLOY_DIR> && pnpm test && systemctl restart babycry
# OTA 固件目标 = server2:<DEPLOY_DIR>/firmware（scripts/publish-firmware.mjs，.ota-publish.env 已配别名与端口；
#   注意 env 显式填 22 会覆盖别名端口致超时，留空即用别名端口）
# ntfy 自托管同机（127.0.0.1:2586 + caddy 路由，topic 等同密码不入库）；
#   注意：NTFY_PRIORITY 必须是数字 1~5（ntfy JSON 发布模式不收 'high' 字符串，会 40024），
#   notify.js 已做字符串名→数字映射兜底（2026-12-04 修复）
# HMS 三项 env（HUAWEI_APP_ID/CLIENT_ID/CLIENT_SECRET）server2 已配齐（HUAWEI_PUSH_ENABLED=true、
#   TEST_MODE=false 普通通道每日 5 条，DEVICE_REMINDER 权益申请后自然解除）；
#   全链路验收通过 2026-12-04（详见 todolist.md「哭声推送通知」节）
```

### WSL 开发机固件烧录路线（原 `todo-配网安全.md` 调试注意，2026-12-04 迁入）

- **编译在 WSL**：`~/.local/bin/pio`（pip --user 装的 PlatformIO）；EI 库在 `~/ArduinoProject/libraries`（`lib_extra_dirs` 第三条）
- **烧录在 Windows**：WSL 构建的 `firmware.bin` 拷到 Windows 侧临时目录，用
  `.platformio\penv\Scripts\python.exe`（自带 pyserial）跑 `tool-esptoolpy\esptool.py`，
  **只烧 app**：`write_flash 0x10000 firmware.bin`（bootloader/分区表不动）
- **PIO 工具链国内下载慢**：走 Windows 侧代理设 `HTTPS_PROXY`；大包用 curl 分块 +
  `pio pkg install -t file://` 本地装，装完**手改 `.piopm` 补 `spec.owner`**（否则 pio 不认会重新下载）
- **烧录后瞬态假死**（SYN 发得出、SYN-ACK 收不进的单向丢包）：用 esptool 跑一次进出下载模式
  （如 `chip_id`）再开串口即恢复
- **WSL server 供板子连接**：portproxy `0.0.0.0:3001 → <WSL IP>:3001`（**WSL 重启后 IP 会变，
  需重新 netsh set**）+ 防火墙放行规则（TCP 3001 入站）；3001 被僵尸 node 占用时 netstat 查两个监听者

## 5. 文档索引

| 文档 | 什么时候看 |
|---|---|
| [todo-产品.md](todo-产品.md) | 产品路线图与实时进度（P0-P2、能力基线、进行中） |
| [todolist.md](todolist.md) | 施工单（配网/遥测/工程债细节）与待真机验证项 |
| [待验证清单-2026-12-02.md](待验证清单-2026-12-02.md) | 壳推送/保活验收清单与条件态补验 |
| [交接-采集服务常开与OTA升级.md](交接-采集服务常开与OTA升级.md) | ✅ 已收口（板子已升到 1.0.5，现为 1.0.6）——保留作背景记录 |
| [交接-OTA局域网直推.md](交接-OTA局域网直推.md) | **OTA `reboot_timeout` 根因（5.6KB/s 窗口瓶颈 + 后端提前判 rebooting）与局域网直推通道——已真机验收通过（1.9MB/63s 全流程）；含 5 个已修缺陷与术语澄清** |
| [方案-接口状态码与业务码设计.md](方案-接口状态码与业务码设计.md) | 接口契约唯一真值（已实施已部署）；动 REST/WS 错误返回或请求层时必读 |
| [方案-壳轮询哭声提醒.md](方案-壳轮询哭声提醒.md) / [方案-uts-keepalive独立进程与防杀优化.md](方案-uts-keepalive独立进程与防杀优化.md) / [方案-原生壳WebSocket秒级推送升级计划.md](方案-原生壳WebSocket秒级推送升级计划.md) | P0-1 推送链路三层方案（P0-1 收口后随清理惯例归档） |
| [方案-开发自测Web调试台与Debugger模式.md](方案-开发自测Web调试台与Debugger模式.md) | 调试台用法与四层防线（真机验收后归档） |
| [Edge_Impulse_数据采集指南.md](Edge_Impulse_数据采集指南.md) | 哭声模型重训练的数据采集（配合 12-02 拍板：板载直录为主） |
| [AGENTS.md](AGENTS.md) | 施工约定全集（UTS 避坑、3.x/PSRAM 坑、Git 安全约束） |
| git 历史 | 已收口文档：11-28 清理 9 份交接 + **12-04 清理 12 份**（OTA 计划 / 登录注册方案 / 设置改版 v1.1.38 / 样式巡检计划 / 上云方案×2 / todo-配网安全 / todo-20261130 / wifi-switching 方案 / 插件市场调研 / 设计需求 v1.1.29 / report）：`git log --diff-filter=D --name-only -- '*.md'` |

## 6. 接手自检

```bash
cd /Users/sheldon/code/workplace/uniapp-mall
git status --short            # 应干净（或仅未跟踪杂项）
adb devices                   # 真机验证需接 P30
ls /dev/cu.usb*               # 板子（插 USB2 原生口；先停串口监听再烧录）
cd server && pnpm test        # 契约测试 15 例应全绿
```

然后按 §1 优先级开工。
