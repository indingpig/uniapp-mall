# 交接：采集服务常开 + 固件 OTA 1.0.5 收尾

> ✅ **2026-12-05 凌晨已收口**：板子现运行 **1.0.6**（1.0.5 已于本会话装机成功，随后又升到 1.0.6）。
> 后续进展与「OTA reboot_timeout 根因」见 **《交接-OTA局域网直推.md》**。
> 以下为当时的原始记录，保留作背景（其中「板子仍在 1.0.4」「待装机」等表述已过期）。

> 2026-12-05 凌晨会话产物。起因：调试页（采集页）连不上设备；拍板：录制是固件常驻能力。
> 现状：**v1.0.5 已发布待装机，板子仍在 1.0.4**，卡在板子 Wi-Fi 信号边缘下载断流。
> 收尾动作只有一步：板子挪到路由器附近，App 点「立即更新」。

## 0. 三十秒看懂

| 项 | 状态 |
|---|---|
| 决策拍板（12-04 用户） | 录制是固件常驻能力，**不随环境变体裁剪**——prod 删除 `ENABLE_COLLECT_SERVER=0`，与 dev 完全同构（「为了录音刷板子」的工作流不可接受） |
| v1.0.5 固件 | ✅ 已编译（Flash 60.1%，采集服务 +59KB）+ 已发布 server2（manifest 生效，sha `f7320a9dcbd44cb9…`，size 1891552） |
| OTA 链路 | ✅ 触发→下发→板子开始下载，全程验证可用；服务端下载路径完美（localhost + CF 公网整包 sha 一致） |
| 板子 BabyMonitor-XXXX | 🟡 在线 @ <WIFI_SSID>（<DEVICE_IP>），fw **1.0.4** @ app1——1.0.5 未装上 |
| App 错误码显示改动 | 代码已落盘（失败页新增「错误码 xxx」小字行），**热推未确认成功**（HBuilderX CLI 两连僵已杀；下次开发顺手重推即可，见 §3 第 5 条） |
| 卡点 | 板子 Wi-Fi 在桌位为信号边缘（-60~-66dBm，周边 24 个 AP），下载 1.9MB 中途断流 → 板侧失败码 `download_timeout`（15s 无数据） |
| 回滚保险 | server2 上 1.0.1~1.0.4 的 bin 都在；重发旧版 manifest 即回滚；双槽不会变砖 |

## 1. 收尾步骤（照做即可）

1. 板子从 Mac 拔下，接**任意 USB 充电头**放到**路由器附近**（不需要电脑；顺带彻底离开串口干扰）
2. 等 App 设备详情显示在线（server 日志 `[WS] deviceInfo updated (fw 1.0.4)`）
3. App → 固件升级页 →「立即更新」
4. **成功判据（唯一可信）**：`ssh <server-alias> "journalctl -u babycry -g 'deviceInfo' | tail"` 出现 `fw 1.0.5`；App 升级成功页
5. 验证采集服务复活：`curl http://<DEVICE_IP>/`（Mac 或手机同网）有响应；App 调试页直连该 IP 或点「扫描」BLE 自动寻址
6. 提交代码（见 §4），完成后本交接归档（12-04 惯例：git 历史可找回）

## 2. 兜底路径（OTA 再失败时）

若挪近路由器后仍 `download_timeout` / `download_aborted`（说明是路由器 2.4G 质量问题而非距离）：

- USB 烧一次 1.0.5 当「出厂 bootstrap」：板子插 Mac USB2 原生口，`~/.platformio/penv/bin/pio run -e baby_cry_detector_prod -t upload`
- prod 与 dev 现在完全同构，烧哪个环境结果一样
- 烧完自动连 Wi-Fi；此后固件采集服务常驻，OTA 优化（如加大断流容忍/断点续传）可另行挂账
- ⚠️ 烧录前先停所有串口监听进程（占口会让 upload 失败，AGENTS.md 有载）

## 3. 本次踩坑（血泪，接手必读）

1. **Mac 打开串口 = 复位板子**（ESP32-S3 USB-Serial-JTAG 的 `USB_UART_CHIP_RESET`）：每次读串口都掐断 wss 连接。**密集开关串口会把芯片锁进 ROM 下载模式**（`boot:0x3 DOWNLOAD`，打印 `waiting for download`，应用不跑）——本次实证。恢复：拔插 USB 断电最稳；esptool 也可（`~/.platformio/packages/tool-esptoolpy/esptool.py --chip esp32s3 --port /dev/cu.usbmodem* --after hard_reset run`）。**OTA 期间严禁碰串口**
2. **「Wi-Fi 每 ~10 分钟断连」是假象**：journal 里断连时间点与串口读取操作一一吻合，全是串口复位造成的——别据此判 Wi-Fi 不稳。真实状态：板子在桌位信号边缘（-60~-66dBm）是真的，但断连频率被人为放大了
3. **App「校验通过，设备重启中」≠ 板子真的在校验**：server 在字节流**发完**时就置 rebooting 态，板子收没收、校验没校验 server 不知道；板侧真实失败经 `otaStatus` 补报，若板子已被打断（如串口复位）就永远不报。**成功/失败唯一判据 = server 日志 `deviceInfo updated (fw x.y.z)`**
4. 失败码两族别混淆：server 态机码（`device_no_response` 15s / `reboot_timeout` 120s）vs 板子原始码（`download_timeout` 15s 断流 / `read_error` / `http_error` / `size_mismatch`…经 otaStatus 上报）。App 失败页已加原始码展示行（`错误码 xxx`，本次改动）
5. HBuilderX 长时间空闲后首推必僵（本次复现两次）：空日志不退出 → 杀 CLI → 重启 HBuilderX 主进程 → `cli open` → 再推（AGENTS.md 既有预案）

## 4. 未提交改动清单（提交前按 AGENTS.md 四步检查流程，gitleaks 必跑）

| 文件 | 来源 | 内容 |
|---|---|---|
| `platformio.ini` | **本次会话** | prod 环境删除 `-DENABLE_COLLECT_SERVER=0`，全量 extends 父环境；注释记录决策与安全权衡 |
| `uniapp/src/pages/firmware/`（整个目录，**未跟踪**） | 此前 OTA 功能开发 + 本次 | 固件升级新页（七大状态机）；本次追加失败页原始错误码展示（`errorCode` ref + `hero__code` 样式） |
| `uniapp/src/pages/device-detail/index.vue`、`src/api/baby.ts`、`server/src/routes/baby.js`、`server/test/ota.test.mjs`、`pages.json`、`components.d.ts` 等 | 此前 OTA 功能开发 | 固件升级入口、otaStore 状态机、契约测试——**非本次会话产物**，提交前需过一遍 |
| `baby-monitor_v1.0.2_20261204.apk`（根目录，未跟踪） | 昨日云打包产物 | 构建 APK，不该入库（挪走或加 ignore） |

## 5. OTA 链路速查（本次已验证）

```
发布  node scripts/publish-firmware.mjs --version 1.0.5 --notes "…"   # 编译 prod + 校验 0xE9/≤3MB + sha256 + 原子 scp
       → server2:<DEPLOY_DIR>/firmware/{manifest.json, baby_cry_detector-<ver>.bin}
触发  App 固件升级页「立即更新」→ POST /api/baby/ota/trigger（ownerGuard；
       设备在线 + manifest 版本 > 板子上报 fwVersion 才发）→ wss 下发 ota_update{version,size,sha256}
下载  板子 GET https://<server>/api/ota/firmware.bin（Bearer DEVICE_TOKEN，流式，
       server 端 15s 看门狗 + rebooting 态广播）；板子 STALL 15s → download_timeout
刷写  双槽备用分区 + 软件 SHA-256 终检 → 翻 otadata → 重启 → wss 回连成功才 mark_valid
监听  journalctl -u babycry -g 'esp32|deviceInfo'   # 唯一可信进度/结果来源
回滚  把旧版 bin 的 manifest 重新发布即可（1.0.1~1.0.4 都在 server2）
```

安全权衡备忘（12-04 拍板）：采集口（WiFiServer 80 + 采集 WS）**当前无鉴权**，家庭内网可接受；
设备若暴露到不可信网络，须先给 collect_server 的 WS 握手加设备令牌校验（`NVS_KEY_DEVICE_TOKEN`
已在固件里，缺的只是采集侧比对逻辑）再考虑其他部署形态。
