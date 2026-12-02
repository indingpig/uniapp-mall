/**
 * OTA 远程刷写引擎 (方案-OTA远程固件升级施工计划.md 阶段 2)
 *
 * 职责边界（与主固件的分工）:
 *   - 本模块: 校验升级参数 → 经 server_link 挂起 WS 释放 TLS 堆 → 从同一
 *     server_url (ws→http / wss→https, 固定路径 /api/ota/firmware.bin) 流式
 *     下载镜像 → 写备用槽 + 边写边算 SHA-256 → 校验通过翻 otadata 重启，
 *     失败则恢复 WS 并把失败码交给 server_link 重连后补报 otaStatus
 *   - 主固件 loop: 检测 otaHasPending() 后负责停推理/停 BLE/停采集会话
 *     （这些子系统句柄在主固件手里），再调 otaRunPending()
 *
 * 防变砖三道保险:
 *   1. 只写非运行槽（Update API 按分区表自动选备用槽），断电/断网旧槽照常启动
 *   2. SHA-256 与 size 双校验，任一不匹配 Update.abort() 不翻槽
 *   3. 新固件启动健康确认（rollback）: onServerLinkState(true) 时调
 *      otaConfirmBootIfPending()，wss 建连成功才 mark_app_valid；
 *      崩溃/联网失效的镜像会被 bootloader 自动回滚（预编译 bootloader 已启用
 *      CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE, 2026-12-01 实测确认）
 */
#pragma once

#include <Arduino.h>

/* 收到 ota_update 指令时调用（server_link 的 handleFrame）：校验参数合法性，
 * 合法则置待执行任务并返回，绝不在 WS 收帧回调里做阻塞刷写 */
void otaRequestUpdate(const char* version, size_t size, const char* sha256);

/* 是否有待执行的升级任务（loop 顶层轮询） */
bool otaHasPending();

/* 是否有升级任务正在执行（loop 据此让路常规事务） */
bool otaIsRunning();

/* 拉起升级（非阻塞）：创建专用 16KB 栈 FreeRTOS 任务执行下载刷写。
 * 2026-12-01 真机教训：HTTPClient→TLS 握手栈深超出 loopTask 8KB 栈
 * （Stack canary watchpoint 触发崩溃），裸 WS 握手能过但 HTTPClient
 * 叠层后不能——OTA 必须有自己的栈。失败时任务内部完成善后（恢复 WS +
 * 失败码入队），调用方稍候经 otaIsRunning() 落定后恢复 BLE 等子系统；
 * 成功路径以 ESP.restart() 结尾 */
void otaRunPending();

/* WS 建连成功后调用（幂等）: 新固件首次健康确认（取消回滚标记）+ 打印
 * 当前运行分区与版本，供真机验收串口比对 */
void otaConfirmBootIfPending();
