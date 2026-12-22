/**
 * 局域网直推 OTA（备选升级通道）
 *
 * 为什么需要它（2026-12-05 真机实证）：
 *   公网 OTA 走 CF → wss 路径，板子实测有效带宽仅 ~5.6KB/s
 *   （lwIP CONFIG_LWIP_TCP_WND_DEFAULT=5760，单窗口/RTT，RTT≈1s），
 *   1.9MB 镜像要 5 分钟以上；而板子侧 `STALL_TIMEOUT_MS=15s` 的断流判定
 *   在这么慢的链路上频繁误判为 download_timeout，同时服务端 `res.on('finish')`
 *   在字节写进内核缓冲时就置 rebooting（≠ 设备已收到），120s 后必然
 *   reboot_timeout。两个超时叠加 → 公网 OTA 在这条链路上几乎不可用。
 *
 * 本通道：手机先把固件下到本地（走手机的好网络，可显示速度/进度），
 * 再经局域网 HTTP 分片直推板子 —— 局域网 RTT ~2ms，同样的 lwIP 窗口
 * 也能跑到 1MB/s 量级，1.9MB 数秒内完成，彻底绕开公网慢链路。
 *
 * 安全边界：
 *   - 必须携带设备令牌（NVS DEVICE_TOKEN），常量时间比对；设备无令牌
 *     （调试态）一律拒绝，绝不放行未鉴权刷写。窗口门禁不再叠加 ——
 *     令牌就是 owner 持有的设备所有权凭证，与 wss 设备通道同一把钥匙
 *   - 只写非运行槽（Update API 自动选备用槽）+ SHA-256 终检，任一不符
 *     即 Update.abort() 不翻槽 —— 与公网 OTA 同一套防变砖保险
 */
#pragma once

#include <Arduino.h>
/* arduino-esp32 3.x 的 WiFiClient 是 NetworkClient 的 typedef，
 * 前置声明 `class WiFiClient` 会与之冲突（incomplete type 报错），
 * 故这里直接取实现头（仅依赖，不引入额外体积） */
#include <WiFiClient.h>

/* 处理 /ota/* 请求（分片接收镜像 → 写备用槽 → 校验 → 翻槽重启）。
 *
 * 返回值语义：true = 本函数已写完 HTTP 响应，**调用方无需再 close**；
 *   但仍建议照 collect_server.cpp 的既有做法做一次 `c.flush(); delay(10);`，
 *   给 TCP 一点时间把缓冲发出去再关闭连接（与本文件其它 HTTP 路由一致）。
 *   false = 未处理（当前实现恒返回 true，保留返回值以便将来分流）。
 * /ota/end 的成功路径在内部以 ESP.restart() 收尾，永不返回。
 *
 * headers 为完整请求头文本（逐行解析、头名大小写不敏感）；
 * leftover/leftLen 是 serveHttp 已从 socket 读进缓冲区、尚未消费的 body
 * 字节（不能丢，否则首片错位）。 */
bool localOtaHandleUpload(WiFiClient& c, const String& method, const String& path,
                          const String& headers, const uint8_t* leftover, size_t leftLen);

/* 是否正在局域网直推刷写（主循环据此让路 / 拒并发） */
bool localOtaIsRunning();

/* 最近一次直推的失败码（空串 = 无）。供 /ota/state 查询与 App 失败提示 */
const char* localOtaLastError();

/* 主循环泵：检测会话空闲超时并自愈（App 崩溃/断网未发 abort 的兜底）。
 * 在 collectServerLoop() 里周期调用；无活动会话时开销为一次布尔判断。
 * 缺了它：对端消失后板子会永久卡在 s_active=true + WS 挂起，设备从 App
 * 视角"离线"且直推入口永远 409，只能拔电恢复。 */
void localOtaLoop();
