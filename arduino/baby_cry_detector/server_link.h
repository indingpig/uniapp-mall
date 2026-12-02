/**
 * 设备侧 WebSocket 客户端 (连接 Node 后端)
 *
 * 职责:
 *   - WiFi 连上后从 NVS 读服务器地址, 连 ws(s)://<host[:port]>/ws?device=esp32
 *     (wss:// 走 WiFiClientSecure + 公网根证书集合 tls_roots.h 校验, 明确超时 +
 *     指数退避; ws:// 保留用于局域网开发调试)
 *   - 上报: {"type":"audio","rms","peak"} 心跳 (监听中 500ms / 空闲 2s)
 *           {"type":"inference","label","score","rms"} (每有新识别结果时)
 *           {"type":"listenState","listening"} (监听状态变化时)
 *   - 接收: {"type":"cmd","cmd":"listen_on"|"listen_off"} → 回调上层
 *
 * RFC6455 客户端实现要点 (与 audio_app 的服务端实现配对参考):
 *   - 客户端发出的帧必须带 4 字节掩码 (XOR); 服务端下行帧不带掩码
 *   - 握手校验 Sec-WebSocket-Accept (SHA1 + 固定 GUID, 复用 mbedtls)
 *   - 断线指数退避重连 3s→6s→12s→24s→30s 封顶 (SERVER_BACKOFF_*), 成功即复位;
 *     重连成功后补发一次当前监听状态
 */
#pragma once

#include <Arduino.h>

typedef void (*ServerCmdCallback)(const char* cmd);
typedef void (*ServerLinkStateCallback)(bool connected);

/* WiFi 连上后调用一次: 从 NVS 读 server_url 并开始连接循环 */
void serverLinkStart(ServerCmdCallback cmdCb, ServerLinkStateCallback stateCb);

/* 主循环泵: 建连/重连/收帧/心跳, 非阻塞 (connect 尝试除外) */
void serverLinkLoop();

/* 监听状态由主固件持有, 变化时同步进来并主动广播一次 */
void serverLinkSetListening(bool on);

/* inferPoll 返回 true 后喂数据, 下一次 loop 发出 */
void serverLinkSetInference(const char* label, float score, uint32_t srcRms);

bool serverLinkIsConnected();

/* 设备令牌被 server 握手期拒绝 (HTTP 401) 时为 true: 重连循环已停止,
 * 恢复途径 = 重新配网 (WiFi 重连会重跑 serverLinkStart 并复位) 或重启 */
bool serverLinkAuthRejected();

/* ==== OTA 支持 (阶段 2, 见 ota_updater.h) ==== */

/* 升级前挂起: 主动断开现有连接 (释放静态 WiFiClientSecure 的 TLS 内部堆),
 * 并暂停 serverLinkLoop 的重连/收发——单 TLS 会话内存预算的另一半 */
void serverLinkSuspendForOta();

/* 升级失败后恢复: 解除挂起, 清退避立即重连; 连上后按既有路径恢复推理 */
void serverLinkResumeAfterOta();

/* OTA 失败码入队 (≤31 字符 snake_case): 重连成功后自动补发
 * {"type":"otaStatus","ok":false,"error":"<err>"} 一帧 */
void serverLinkQueueOtaError(const char* err);
