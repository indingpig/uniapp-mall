/**
 * 共享配置常量
 * 被 ble_provision / wifi_connect / 主固件引用
 */
#pragma once

/* ================================================================== */
/*  固件版本号 (OTA 链路, 方案-OTA远程固件升级施工计划.md 阶段 1)          */
/*  这里只是缺省兜底; 正式值由 platformio.ini build_flags 的               */
/*  -DFW_VERSION=\"x.y.z\" 编译期注入 (dev/prod 两个 env 各一份, 发布脚本   */
/*  --version 覆盖)。server_link 经 deviceInfo 上报, 服务端据此比对更新    */
/* ================================================================== */
#ifndef FW_VERSION
#define FW_VERSION "1.0.0"
#endif

/* ================================================================== */
/*  NVS 存储                                                            */
/* ================================================================== */

#define NVS_NAMESPACE          "baby-monitor"
#define NVS_KEY_WIFI_SSID      "wifi_ssid"
#define NVS_KEY_WIFI_PASS      "wifi_pass"
#define NVS_KEY_SERVER_URL     "server_url"
/* 多 Wi-Fi 凭据库 (2026-11-30 无感切换): 槽位键动态拼接 "w_s0".."w_s4" (SSID)
 * 与 "w_p0".."w_p4" (Pass), 数量键 wifi_cnt (uint8)。旧单键保留: 首次启动迁移
 * 进槽 0, 且每次落盘同步回写旧键为槽 0 (旧固件回滚后仍能联网) */
#define WIFI_MAX_SAVED         5
#define NVS_KEY_WIFI_COUNT     "wifi_cnt"
#define NVS_KEY_INFER_ON       "infer_on"   // 监听偏好 (bool, 默认 true): App listen_on/off 持久化于此
#define NVS_KEY_DEVICE_TOKEN   "dev_token"  // 设备令牌 (2026-11-26 鉴权): 配网时 App 经 BLE 写入
#define SERVER_URL_MAX_LEN     96      // 服务器地址上限 (写入口校验, 见 server_url.h)
#define DEVICE_TOKEN_MAX_LEN   80      // 设备令牌上限 (hex 64 字符留余量)
// 已废弃: NVS_KEY_RST_SEQ / NVS_KEY_LAST_RST (RST 连击方案, 2026-11-08 移除;
// 残留键值留在 NVS 里无害, 恢复出厂时会一并擦除)

/* ================================================================== */
/*  WiFi 连接参数                                                       */
/* ================================================================== */

#define WIFI_CONNECT_TIMEOUT_MS   30000   // 连接超时
#define WIFI_CHECK_INTERVAL_MS    3000    // 状态轮询间隔
#define WIFI_MAX_ATTEMPTS         10      // 超时前轮询次数

/* 掉线自动重连 (曾连上后掉线, 或首轮尝试放弃后的自愈):
 * 退避序列 3s → 30s → 60s 封顶, 连上即清零回 3s */
#define WIFI_BACKOFF_FIRST_MS     3000    // 掉线后首次重连退避
#define WIFI_BACKOFF_STEP2_MS     30000   // 第二档退避
#define WIFI_BACKOFF_MAX_MS       60000   // 退避封顶 (之后每次均此值)

/* 智能选网 + 防变砖超时 (2026-11-30 多凭据状态机, 见 wifi_connect.cpp):
 * 旧三常量 (WIFI_CONNECT_TIMEOUT_MS / WIFI_CHECK_INTERVAL_MS / WIFI_MAX_ATTEMPTS)
 * 保留仅作兼容, 新状态机不再引用 */
#define WIFI_AUTO_ATTEMPT_TIMEOUT_MS    12000  // 自动选网单热点连接上限
#define WIFI_HIDDEN_FALLBACK_TIMEOUT_MS 10000  // 隐藏 SSID 槽位 0 兜底直连上限
#define WIFI_MANUAL_ATTEMPT_TIMEOUT_MS  15000  // BLE 手动配网单次上限
#define WIFI_MANUAL_MAX_ATTEMPTS        2      // BLE 手动配网最多 2 次 (30s 内收口)
#define WIFI_SCAN_RETRY_GAP_MS          5000   // 0 命中时第 1→2 轮扫描间隔
#define WIFI_NO_AP_STREAK_TO_OPEN_BLE   2      // 连续 N 轮无已知 AP 后触发自动配网窗
#define WIFI_SCAN_POLL_INTERVAL_MS      500    // 扫描态/连接态检查间隔

/* ================================================================== */
/*  BLE 状态值 (通过 Status 特征值通知 App)                              */
/* ================================================================== */

#define BLE_STATUS_IDLE             "idle"
#define BLE_STATUS_SCANNING         "scanning"             // 正在扫描周边 WiFi (配网辅助)
#define BLE_STATUS_CONNECTING_WIFI  "connecting_wifi"
#define BLE_STATUS_WIFI_CONNECTED   "wifi_connected"
#define BLE_STATUS_SERVER_CONNECTED "server_connected"
#define BLE_STATUS_ERROR_WIFI       "error:wifi_failed"
#define BLE_STATUS_ERROR_WIFI_PASS  "error:wifi_password"  // 密码错误 (4 次握手超时), App 就地提示
#define BLE_STATUS_ERROR_SSID       "error:ssid"  // SSID 非法 (空/超 32 字节), 写入被拒
#define BLE_STATUS_ERROR_SERVER_AUTH "error:server_auth"  // 设备令牌被 server 握手期拒绝 (401), 已停止重连
#define BLE_STATUS_ERROR_PROVISION  "error:provisioning_closed"  // 配网窗口未开, 写入被拒
#define BLE_STATUS_ERROR_SERVER_URL "error:server_url"  // 服务器地址未通过校验, 写入被拒
#define BLE_STATUS_ERROR_DEVICE_TOKEN "error:device_token"  // 设备令牌非法 (超长/含非法字符), 写入被拒
#define BLE_STATUS_ERROR_AUTH_REQUIRED "error:auth_required"  // 受信任窗 (AUTO) 提交须先验匹配 DEVICE_TOKEN
#define BLE_STATUS_FACTORY_RESET    "factory_reset"  // 恢复出厂 (BOOT 长按 10s) 触发时经 BLE 通知

/* ================================================================== */
/*  BOOT 键: 配网窗口开关 + 长按恢复出厂 (双轨制主手势)                   */
/*  出厂态 (NVS 无凭据) 窗口常开; 已配网设备窗口常闭                    */
/*    按住 3s 松手 → 配网窗口; 按住 10s (按住中) → 恢复出厂              */
/* ================================================================== */

#define BOOT_BTN_PIN              0      // DevKitC 自带 BOOT 键 (GPIO0, 低电平按下)
#define BOOT_HOLD_WINDOW_MS       3000   // 按住 3s → 打开配网窗口
#define BOOT_HOLD_RESET_MS        10000  // 按住 10s → 恢复出厂 (按住中触发, 不等松手)
#define PROVISION_WINDOW_MS       (5UL * 60UL * 1000UL)  // 窗口时长: 5 分钟
#define PROV_LED_FAST_MS          100    // 窗口期 LED 快闪周期
#define PROV_LED_SLOW_MS          500    // 出厂态待配网 LED 慢闪周期

/* ================================================================== */
/*  音频链路 (audio_pipeline / baby_infer / collect_server / server_link) */
/*  硬件与参数必须与数据采集原型 audio_app、推理原型 esp32_microphone      */
/*  逐位一致: 训练数据 = 推理输入, 改动任何一项都要同步重训评估            */
/* ================================================================== */

#define AUDIO_SAMPLE_RATE         16000
#define AUDIO_PIN_WS              4     // INMP441 WS
#define AUDIO_PIN_SCK             5     // INMP441 SCK
#define AUDIO_PIN_SD              6     // INMP441 SD

#define AUDIO_CHUNK_SAMPLES       1024  // 采集任务每次 I2S 读取的样本数 (2KB)

// 推理窗大小 = EI_CLASSIFIER_RAW_SAMPLE_COUNT (模型元数据, 16000 = 1s @16kHz)。
// EI 模型头文件只能被 baby_infer.cpp 一个编译单元包含 (多处包含会链接期
// 重复定义), 因此这里用宏同步; baby_infer.cpp 有编译期一致性校验,
// 换模型窗口大小时改这里即可
#define INFER_WINDOW_SAMPLES      16000

// 电平表环形缓冲: 0.0625s (2KB)。/rms 轮询 200ms 只取最新电平, 够用; 给
// BLE+全常驻缓冲的预算让路 (2026-11-20 内存重整, 见 WS_RING_SECONDS 注释)
#define RMS_RING_SAMPLES          (AUDIO_SAMPLE_RATE / 16)

// 采集推流环形缓冲: 4s (128KB), 开机常驻预分配 (audio_pipeline.cpp)。
// 历史: 原 2s 运行期分配在 2.0.x 已配网+连服态必碎片化失败 (2026-11-20 真
// 机采集被拒), 一路砍到 0.25s/8KB 常驻保竞技场连续块 —— 那是内部堆饥荒的
// 约束。3.x+PSRAM 后缓冲落 PSRAM (开机日志 @ PSRAM), 深缓冲零内部堆代价。
// 2026-11-24 诊断版实测: App 消费最大单次卡顿 1.24s (TCP 背压), 0.25s 环
// 被打穿 (35936 丢样/170s); 4s = 观测尖峰 ×3 余量
#define WS_RING_SECONDS           4.0f
#define WS_RING_SAMPLES           (int)(AUDIO_SAMPLE_RATE * WS_RING_SECONDS)

/* AGC (与 esp32_microphone.ino 的 apply_agc / audio_app_uni 的 audio.js 一致):
 * 每个推理窗(1s)按 目标RMS/实际RMS 计算增益, 限幅后归一化到训练分布 */
#define AGC_TARGET_RMS            2500.0f
#define AGC_MIN_GAIN              0.25f
#define AGC_MAX_GAIN              64.0f

/* server 上报节奏 (ws -> 后端, 消息 {"type":"audio","rms","peak"}):
 * 监听中 500ms —— 对齐后端 detector 滑动窗口的节奏;
 * 空闲 2s —— 仅作在线心跳 (后端 15s 无数据判离线) */
#define SERVER_REPORT_MS_ACTIVE   500
#define SERVER_REPORT_MS_IDLE     2000

/* WS 断线重连指数退避 (2026-11-29, 取代原固定 SERVER_RECONNECT_MS 3s):
 * 3s → 6s → 12s → 24s → 30s 封顶; 连接成功或 serverLinkStart() 时复位回 MIN。
 * 7x24 上线态: 后端/网络长时间不可达时不再每 3 秒空撞 DNS+TCP */
#define SERVER_BACKOFF_MIN_MS     3000
#define SERVER_BACKOFF_MAX_MS     30000

/* TLS (wss) 模式专用: SNTP 校时门槛。1970 年盲拨 TLS 会因证书 notBefore
 * 校验直接失败 (BADCERT_FUTURE), 故 time() 未过该纪元前暂缓建连 (serverLinkLoop)。
 * 1700000000 = 2023-11-14, 远晚于任何现役证书的有效起点 */
#define SERVER_TLS_MIN_EPOCH      1700000000UL

/* 局域网采集服务总开关: 开发/联调用默认 1 (WiFiServer(80) + mDNS + 板载采集页);
 * 生产(上线)固件经 [env:baby_cry_detector_prod] 置 0 —— collect_server 整体
 * 编译剔除 (含 audio_pipeline 的 128KB wsRing 预分配), 设备只与后端 wss 通信,
 * 不暴露任何局域网明文口。BLE 配网路径不受影响 */
#ifndef ENABLE_COLLECT_SERVER
#define ENABLE_COLLECT_SERVER 1
#endif

/* 死链检测 (TCP 半开黑洞: 板子在发 audio, 服务端早已不可达, 但 TCP 写不报错,
 * 双方各揣着一条「假活」连接, App 周期性误判离线):
 * 固件每 SERVER_PING_MS 发一帧 WS ping (服务端 ws 库自动回 pong),
 * 超过 SERVER_DEAD_LINK_MS 未收到服务端任何字节即判死链, 主动断开走重连 */
#define SERVER_PING_MS            10000  // 心跳 ping 间隔
#define SERVER_DEAD_LINK_MS       30000  // 无任何下行字节的死链判定阈值 (≈3 个 ping 周期)
