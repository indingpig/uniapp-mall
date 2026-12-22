# 交接：OTA reboot_timeout 根因 + 局域网直推升级通道

> 2026-12-05 凌晨会话产物（承接《交接-采集服务常开与OTA升级.md》，该文档所述 1.0.5 已装机成功）。
> 本会话解决：**OTA 报 `reboot_timeout` / 板子升不上去**，并新增「局域网直推」备选通道。
> 板子现状：**BabyMonitor-XXXX 已运行 fw 1.0.6 @ app1**（USB 烧过一次 dev 版，最后一次公网 OTA 成功落 1.0.6）。

## 0. 三十秒看懂

| 项 | 状态 |
|---|---|
| 报障 | App 升级固件失败，错误码 `reboot_timeout` |
| **真因（两个缺陷叠加）** | ①公网链路给板子只有 **~5.6KB/s**（板子 lwIP `CONFIG_LWIP_TCP_WND_DEFAULT=5760` 单窗口 × RTT≈1s），1.9MB 要 5 分钟 → 板侧 `STALL_TIMEOUT_MS=15s` 频繁误判 `download_timeout`（实测两次分别在 48%、65% 断流）；②服务端 `res.on('finish')` 只要字节写进内核缓冲就置 `rebooting`（**≠ 设备已收到**），120s 看门狗到点判 `reboot_timeout`——此时板子往往还在下载 |
| 实测证据 | 服务端显示 100%/rebooting 时，板子才下到 13%；板子 22:35 断开→服务端 22:37:12 判 reboot_timeout→板子 22:39 回连仍是旧版本 |
| **新增通道** | 局域网直推：手机下载固件到本地（显速度/进度）→ 分片 HTTP 推板子 → 板子终检翻槽。1.9MB **22.5 秒 / 82KB/s** 完成（curl 实测，见 §3） |
| 固件 | `local_ota.cpp/h` 新增（分片接收 + SHA-256 终检），已编入 1.0.6，Flash 60.3% |
| 服务端 | `/api/ota/firmware.bin` 支持 **Range 206**；新增 `GET /api/baby/ota/manifest`（含 sha256） |
| App | `utils/firmwarePush.ts` 新增；升级页优先直推、失败回退公网通道 |
| **验收** | ✅ **已真机全链路通过（2026-12-05 22:11）**：App 下 1.9MB 用 **39s**，推板子 **24s**，翻槽到 1.0.11，App 显示「升级成功 v1.0.10 → v1.0.11」。见 §4 |
| 本会话另修 5 个真实缺陷 | ①漏注入 `X-Family-Token` ②本机无设备令牌 ③`probeDevice` 只认 200 ④App 无 Web Crypto 致本机校验恒失败 ⑤后端 `otaState` 陈旧 failed 永久卡住。详见 §4.2 |

## 1. 根因证据链（别再按「Wi-Fi 信号差」查）

板子串口日志（`[OTA]` 前缀）与服务端状态机对账，两个缺陷各自可独立复现：

```
板子: [OTA] 开始升级 → 1.0.5 (1891552 bytes)
     [OTA] 131072 / 1891552 (6%)  … 约 8KB/s
     [OTA] 917504 / 1891552 (48%)
     [OTA] ERR: 下载/刷写失败 (download_timeout) @ 917504/1891552
板子: [ServerLink] OTA 失败码已补报: download_timeout   ← 但服务端已判超时，此报告无人接收
服务端: otaState = {state:'failed', error:'reboot_timeout'}
```

- **服务端 100% 是假象**：`ota.js` 的 `res.on('finish')` 在数据交给内核时就触发，不等设备收完。
- **`reboot_timeout` 只是「没在 120s 内带新版本回连」**，不等于设备刷写失败；本会话最后一次就是「服务端报 reboot_timeout，但板子实际升到了 1.0.6」。
- 带宽判据（本机同链路）：Mac 经 CF 下 1.9MB ≈ 4.2s（450KB/s）；板子同镜像 ≈ **8KB/s**。差值来自板子 TCP 窗口/单流，不是 Wi-Fi 信号（实测 RSSI -41~-53，很好）。
- **别再用「板子挪路由器附近」当解**：那解决不了 5.6KB/s 的窗口瓶颈。

## 2. 局域网直推协议（已实现并 curl 验证）

固件端点（`local_ota.cpp`，仅在 `ENABLE_COLLECT_SERVER` 下编译，端口 80）：

| 端点 | 作用 |
|---|---|
| `POST /ota/begin` | 头 `X-Fw-Version`/`X-Fw-Size`/`X-Fw-Sha256`；停推理 + 挂 WS + 开备用槽 |
| `POST /ota/chunk` | 头 `X-Chunk-Offset` + 32KB body；**每个 200 = 该段真的写进 flash** |
| `POST /ota/end` | 终检 SHA-256 → 通过则翻槽并 `ESP.restart()` |
| `POST /ota/abort` | 主动放弃（App 任一分片失败即调用） |
| `GET /ota/state` | `{active,written,expected,err}` |

安全边界：全部端点要求 `X-Device-Token`（与 NVS 里 `DEVICE_TOKEN` 常量时间比对），无令牌设备直接拒绝；**不叠加配网窗口门禁**（令牌即所有权凭证，否则每次升级都要按 BOOT 键开窗，不可用）。只写非运行槽 + SHA-256 终检，与公网 OTA 同一套防变砖保险。

服务端 `GET /api/ota/firmware.bin` 新增 `Range` 支持（206），供 App 分段拉取并显示真实进度；新增 `GET /api/baby/ota/manifest`（ownerGuard，含 sha256）。

## 3. 已验证结果（curl 全链路）

```
begin  → {"ok":true,"size":1891552,"chunkMax":65536}
chunk×58 → 100%  TOTAL 22.54s  82 KB/s
end    → {"ok":true,"version":"1.0.5"}
板子串口: [LocalOTA] 校验通过, 已翻槽 → 1.0.5, 300ms 后重启
         [OTA] running fw 1.0.5 @ app1 (img state: 2, confirm=OK)
服务端:  fw=1.0.5  update=None
```

鉴权负测试：无令牌 401、错令牌 401、正确令牌 200。服务端契约测试 **153 例全绿**
（新增 6 例覆盖者：Range 切片逐字节一致、尾段/416 越界、**Range 不推进状态机**、
**Range 不占用设备下载防重入标志**、manifest owner 可读且 sha 一致、匿名/member 401/403）。

**abort 分支（防变砖关键）也实测过**：begin → 推 8 片（262144 字节，**91 KB/s**）→ `/ota/abort`
→ `state` 返回 `{"active":false,"written":0,"err":"aborted_by_app"}`，板子重启后仍
`running fw 1.0.6 @ app1`（**未翻槽、未变砖**，备用槽半成品被 Update.abort() 丢弃）。

**App 侧请求格式也已逐项对齐验证**（用与实际代码完全相同的 header 顺序/字段 curl 复现）：
`GET /api/baby/ota/manifest`（带 `x-family-token`）→ 200 + sha256；Range 拉取 → 206；
`POST /ota/begin|chunk|end`（带 `X-Device-Token`）→ 200。

## 4. 验收结果（2026-12-05 22:11 全链路通过）

### 4.1 App 端直推：**已真机验收通过** ✅

真机实测（板子 BabyMonitor-XXXX / 手机 P30 / 同一家庭 Wi-Fi）：

| 阶段 | 证据 |
|---|---|
| 直推接管 | App toast「局域网直推已接管」；页面标题变「正在下载固件到手机…」 |
| 下载到手机 | Range 分段 64KB×29，**39 秒**拉完 1.9MB（约 390KB/s），显示真实字节数与速度 |
| 推送到设备 | 板侧串口 `[LocalOTA] begin → 1.0.11`，逐片 32KB ACK，**24 秒**推完 |
| 校验翻槽 | 板侧 `[LocalOTA] 校验通过, 已翻槽 → 1.0.11` |
| 重启确认 | 板侧 `running fw 1.0.11 @ app0`；后端 `fwVersion=1.0.11` |
| **App 结果页** | 「升级成功 / v1.0.10 → v1.0.11 / 当前运行版本 v1.0.11 · 已是最新」 |

对比公网通道（同一镜像）：约 **8KB/s 且必撞 15s 断流**，直推 **~390KB/s** 且全程零重试。

### 4.2 本会话修掉的 5 个真实缺陷（都已真机验证）

1. **`fetchFirmwareManifest` 漏注入 `X-Family-Token`** → 该端点 ownerGuard，漏了必 401 →
   直推静默回退公网。这是「App 里点升级总是走公网」的**首要原因**。
2. **本机没有设备令牌** → 令牌原本只能由 owner 从服务器 `.env` 手抄进配网页，未配过网的手机
   压根没有这个键（真机实测 toast 显示「直推跳过: 本机无设备令牌」）。**新增后端
   `GET /api/baby/device-token`（ownerGuard）+ App `ensureDeviceToken()` 自动取并缓存**。
3. **`probeDevice` 只认 200** → 板子 <1.0.6 时返回 404 被误判成「设备不可达」，提示误导。
   改为三态 `ok / no_endpoint / unreachable`，分别给出准确文案。
4. **App 端无 Web Crypto 导致本机 SHA-256 恒失败** → `crypto.subtle` 不存在时 `sha256Hex`
   返回空串，被当成「校验不通过」，每次直推都在下载完成后抛 `local_sha256_mismatch`。
   改为**空串即跳过本机校验**（安全门始终是板侧 SHA-256 终检）。
5. **后端 `otaState` 陈旧 `failed` 永久卡住** → `onDeviceConnected` 原先只在 `isBusy()` 时
   收敛；直推不经过该状态机，完成后后端仍停在上一轮公网失败态，App 轮询读到就误报
   「升级未能完成」（实测：板子已 1.0.10，后端还挂着 target 1.0.7 的 reboot_timeout）。
   改为**分语义收敛**：进行中（triggered/downloading/rebooting）时收敛 `done` 并广播；
   非进行中的陈旧终态则**静默复位 `idle`**（清 targetVersion/error/percent，不广播 done）。
   刻意不广播 done：done 会带着过时的 targetVersion 发出去，等于伪造一次「升到了旧版本」。
   已加回归测试。

### 4.3 仍存在的限制（非阻塞）

1. 直推要求板子固件 **≥ 1.0.6**（含 `/ota/*` 端点）。1.0.5 及更早没有这些端点，
   探测会返回 `no_endpoint` 并回退公网通道 —— **属预期行为**。
2. `probeDevice` 依赖 `device.ip`（deviceInfo 上报）；设备离网/重启窗口内取不到会跳过直推，
   这是有意的安全回退。
3. 公网通道本身未改：慢链路 15s 断流 + 120s 重启超时依然存在（本次用直推绕过）。
   要根治需调大板侧 `STALL_TIMEOUT_MS`（如 60s）并把后端 `markRebooting` 改成以设备回连为准。

## 5. 术语澄清（本项目「服务端」有三个，别混）

| 说法 | 实际指什么 | 代码 | 跑在哪 |
|---|---|---|---|
| **后端 / Node 服务端** | REST+WS 汇接、OTA 状态机、固件托管 | `server/` | VPS，systemd 服务名 `babycry` |
| **板子 HTTP 服务** | 局域网采集页 + `/ota/*` 直推端点 | `arduino/.../collect_server.cpp`（`WiFiServer(80)`） | **ESP32 自己** |
| **板子 WS 客户端** | 连后端 wss 收发指令/遥测 | `arduino/.../server_link.cpp` | **ESP32 自己** |

本会话重启的是**后端**（`systemctl restart babycry`，共 3 次：部署 Range/manifest、部署
device-token、清理卡住的 `rebooting` 态）。板子的 HTTP 服务不归 systemd 管，只随板子复位/OTA 重启。

⚠️ **升级后误报「升级未能完成」的真因**（2026-12-05 实证）：
后端 `otaStore` 的 `onDeviceConnected()` 原先只在 `isBusy()`（triggered/downloading/rebooting）
时才收敛状态。局域网直推**根本不经过后端状态机**，直推完成后板子带新版本重连时，
后端仍停在上一轮公网失败留下的 `failed / target 1.0.7 / reboot_timeout`；
App 轮询读到这个**陈旧 failed** 就显示失败页，而板子实际已是 1.0.10。
**已修**：`onDeviceConnected` 改为「设备版本 >= 记录目标」即收敛，但**分语义**——
进行中 → `done` 并广播；非进行中的陈旧终态 → 静默复位 `idle`（不广播 done，
避免带着过时 targetVersion 伪造成功）。不再限定 `isBusy()` 才处理
（否则一旦进入 failed 就永久卡住，污染后续每次升级）。
**排查口诀**：怀疑升级结果时，先对比 `fwVersion`（设备真值）与 `otaState`（状态机），
两者矛盾时永远是 `otaState` 陈旧。

## 6. 环境/命令速查（本会话新增）

```bash
# 板子串口（读串口会复位板子，OTA 期间严禁）：先装好再用 pyserial 直读
~/.platformio/penv/bin/python /tmp/serial_cap.py     # 自带 dtr=False

# 直推 curl 全流程（TOK = server .env 的 DEVICE_TOKEN）
TOK=$(ssh <server-alias> "grep '^DEVICE_TOKEN=' <DEPLOY_DIR>/.env | cut -d= -f2")
curl -X POST -H "X-Device-Token: $TOK" -H 'X-Fw-Version: 1.0.6' \
  -H 'X-Fw-Size: <size>' -H 'X-Fw-Sha256: <sha>' http://<DEVICE_IP>/ota/begin
# 之后按 32KB 分片 POST /ota/chunk（X-Chunk-Offset 必须等于已写字节数）
curl -X POST -H "X-Device-Token: $TOK" http://<DEVICE_IP>/ota/end

# 服务端查状态（注意用 x-family-token，不是 Bearer）
curl -H 'x-family-token: <owner token>' https://<your-domain>/api/baby/device
# → data.otaState 是唯一状态源；data.fwVersion 是设备真实版本
```

- **SSH 到 server2 偶尔 `SSH 端口 Connection refused`**：本会话遇到一阵（ping 通、HTTPS 正常），属瞬时/可能 fail2ban，稍等或重试即可；发版脚本最后的 `chown` 失败不影响产物（固件+manifest 已原子 mv 到位）。
- **手工降级/回滚固件必须写到当前运行槽**：分区表 `app0=0x10000 / app1=0x310000`（`partitions_n16r8.csv`）。
  板子常驻 **app1**，只写 `0x10000` 不会生效（本会话踩过：写完仍显示旧版本，因为 otadata 仍指向 app1）。
  正确做法（用 pio 自带 python，系统 python 无 pyserial）：
  ```bash
  ~/.platformio/penv/bin/python ~/.platformio/packages/tool-esptoolpy/esptool.py \
    --chip esp32s3 --port /dev/cu.usbmodem* --after hard_reset \
    write_flash 0x310000 <旧固件.bin>
  ```
  比 `pio run -t upload`（会重编译 3 分钟）快得多，几秒完成。
- **手机自动化验证会被锁屏卡住**：`adb input` 不能越过指纹/密码锁屏；屏幕还会自动休眠
  （`svc power stayon true` 只在插 USB 且允许时生效）。真机验证需人在手机旁解锁一次。
- `arm-none-eabi` 编译需写 `~/.platformio`：沙箱若是 workspace-write 会报 `PermissionError: platforms.lock`，需 danger-full-access。

## 7. 附带修复：固件版本页顶部卡 UI 错位（2026-12-05）

用户报「设备详情 → 固件版本页最顶上卡片 UI 有错位」。对照设计稿
`uniapp/disign/宝宝监控App-固件版本详情-设计稿.html` 修了三处，**根因是同一个 Sass 陷阱**：

### 7.1 真因：`-rpx(4)` 不是函数调用（徽章压住版本号）

```scss
// ❌ 原来这么写
right: -rpx(4);   bottom: -rpx(4);
```

Sass 只把 `rpx(...)` 当函数；写成 `-rpx(4)` 时**原样输出成非法 CSS**：

```css
right: -rpx(4);   /* 浏览器整条丢弃 → 定位失效 */
```

实测（`node` + sass 编译验证）：
- `right: -rpx(4)` → 输出 `right: -rpx(4)`（非法）
- `right: rpx(-4)` → 输出 `-7.6923rpx`（正确）

`right/bottom` 失效后徽章退回 `static` 位置压在「v1.0.11」上——这就是肉眼看到的错位。
全项目只有这一处踩坑，已改 `rpx(-2) / rpx(-1)`，并在代码里留了注释防复发。

### 7.2 徽章位置对齐设计稿

设计稿：图标圆 `cx=195 cy=152 r=34`，徽章 `cx=220 cy=176 r=11`
→ 角标中心距圆心 34.66 ≈ r，**徽章中心正好落在圆周上**。
换算到 68px 圆容器：`left=48 / top=47`，等价 `right=-2 / bottom=-1`（已按此实现，像素校验吻合）。

### 7.3 卡片上下留白

| 项 | 设计稿 | 修复前 | 修复后 |
|---|---|---|---|
| 卡顶 → 圆顶 | 22px | 25px | **21px** ✅ |
| 说明字底 → 卡底 | 26px | ~34px | 收敛（差 ≤5px） |
| `hero__title` margin-top | 16px | 12.5px（24rpx） | **16px** ✅ |
| `hero__meta` margin-top | 17px | 6.2px（12rpx） | **17px** ✅ |
| `hero__meta` line-height | — | 默认 ~1.4（行盒虚高） | **1.3** 显式 |

排查方法备忘：真机截图 → 用 PIL 按 `1080/390` 换算到设计 px → 与 SVG 坐标逐项比对；
设计稿可用 headless Chrome 渲染成 PNG 做并排目视对比。

## 8. 改动文件清单

| 文件 | 内容 |
|---|---|
| `arduino/baby_cry_detector/local_ota.cpp/h` | **新增**：局域网直推（分片接收/终检/翻槽） |
| `arduino/baby_cry_detector/collect_server.cpp` | 挂 `/ota/*` 路由（在窗口门禁之前，令牌鉴权） |
| `platformio.ini` | `build_src_filter` 加 `+<local_ota.*>` |
| `server/src/routes/ota.js` | Range 206 分段拉取 |
| `server/src/routes/baby.js` | `GET /ota/manifest`（ownerGuard） |
| `uniapp/src/utils/firmwarePush.ts` | **新增**：Range 下载 + 分片推送 + 版本等待 |
| `uniapp/src/pages/firmware/index.vue` | 直推优先 + 失败回退；运行态显示速度/真实字节 |

提交前按 AGENTS.md 四步走（gitleaks 必跑）。

## 9. 文档索引补充

- 本会话处理的是「OTA 报错」，链路的日常用法仍看《方案-接口状态码与业务码设计.md》与 `交接-README.md`。
- 板子已 1.0.6：采集服务常开（`[Collect] server on <ip>:80`）+ 局域网直推端点均可用。
