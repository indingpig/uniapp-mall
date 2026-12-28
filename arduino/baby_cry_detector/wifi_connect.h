/**
 * WiFi 连接模块 (2026-11-30 多凭据状态机)
 *
 * 职责:
 *   - NVS 多凭据库 (MRU 最多 5 组), 旧单键平滑迁移
 *   - 显式状态机 (IDLE/SCANNING/CONNECTING_AUTO/CONNECTING_MANUAL/CONNECTED/BACKOFF_WAIT):
 *     掉线后后台扫描, 命中任一已存网络按信号择优选连 —— 设备在家/办公室等
 *     多环境间搬动零操作自连 (场景 A); 连续无命中自动请求开受信任配网窗 (场景 B)
 *   - BLE 手动配网失败不覆盖 NVS, BLE 断开后自动回滚连回旧网 (防变砖)
 *   - 连接状态通过回调上报 (通常转发给 BLE 模块通知 App)
 *
 * 与 BLE 模块解耦:
 *   - 通过 wifiConnectInit() 传入状态回调 + 无已知网回调 (自动开窗)
 *   - 通过 wifiConnectBegin() 由上层 (BLE 凭据回调) 触发连接
 *   - 射频互斥: BLE 会话/列表扫描期间后台扫描让路 (BACKOFF 暂缓);
 *     BLE 列表扫描前经 wifiConnectAbortScan() 清本模块的扫描残留
 *
 * 使用:
 *   wifiConnectInit(onStatus, onNoKnownAp);        // setup 中初始化
 *   wifiConnectBegin(ssid, pass);                  // 收到新凭据时调用
 *   wifiLoop();                                    // loop 中轮询
 */
#pragma once

#include <Arduino.h>

/* 状态回调: 上报 WiFi 连接状态变化 (见 config.h BLE_STATUS_* 宏) */
typedef void (*WifiStatusCallback)(const char* status);

/* 无已知网回调: 已存网络连续扫描无命中 / 全部连接失败时触发一次
 * (主固件据此自动开启受信任 BLE 配网窗; BLE 会话中由固件侧守门跳过) */
typedef void (*WifiNoKnownApCallback)();

/**
 * 统一限制 WiFi 发射功率 (15dBm)。
 * 默认 20dBm 的 TX 峰值电流会拉垮开发板 3.3V 轨 (PSRAM/内部 RAM 随机位翻转 →
 * lwIP/WiFi 驱动/堆损坏 + WDT 复位), 必须在 STA 启动阶段就生效, 不能等连上后。
 * arduino-esp32 3.x 中需在 WiFi.mode(WIFI_STA) / WiFi.begin 启动 STA 之后调用才成功;
 * 失败时打印串口告警便于真机排查。返回是否设置成功
 */
bool wifiApplyTxPower();

/**
 * 初始化 WiFi 模块
 * - 读取 NVS 多凭据库 (含旧单键迁移), 有凭据则排定首轮后台扫描
 * @param statusCb 状态回调 (可能为空)
 * @param noKnownApCb 无已知网回调 (可能为空)
 */
void wifiConnectInit(WifiStatusCallback statusCb, WifiNoKnownApCallback noKnownApCb = nullptr);

/**
 * 使用新的凭据开始连接 (BLE 手动配网路径, 非阻塞)
 * - 先中止并清理后台扫描残留; 失败不覆盖 NVS, BLE 断开后自动回滚旧网
 * @param ssid WiFi 名称
 * @param pass WiFi 密码
 */
void wifiConnectBegin(const String& ssid, const String& pass);

/**
 * 立即用 NVS 已存凭据发起重连 (非阻塞)。
 * 「已配网设备仅更新服务器地址/令牌」场景专用: 设备可能正处于掉线退避态
 * (最长 60s), 用户提交仅改服务器地址后要立刻看到结果, 不该干等退避到期。
 * BLE 会话中直接对槽 0 直连 (绕开扫描互斥); 其余情况提前下一轮扫描。
 * 条件不齐 (无已存凭据/已连接/正在尝试) 时为无害空操作
 */
void wifiReconnectSaved();

/**
 * 中止并清理后台选网扫描 (esp_wifi_scan_stop + scanDelete)。
 * 供 ble_provision 在发起 BLE 列表扫描前调用: 两个模块共用全局扫描状态机,
 * 不清会让 BLE 扫描撞 ESP_ERR_WIFI_STATE 或读到陈旧结果。
 * 无扫描在跑时调用无害
 */
void wifiConnectAbortScan();

/**
 * 本模块后台选网扫描是否进行中 (供 ble_provision 判断是否需要先 abort)
 */
bool wifiIsScanning();

/**
 * 状态轮询 (必须在主 loop 中调用)
 */
void wifiLoop();

/**
 * 当前是否已连接 WiFi
 */
bool wifiIsConnected();

/**
 * NVS 中是否已保存 WiFi 凭据 (含旧键迁移后的结果)
 * 用于判定「出厂态」: 无凭据 = 配网窗口常开
 */
bool wifiHasSavedCredentials();

/**
 * 获取本地 IP (未连接时返回 "0.0.0.0")
 */
String wifiGetIP();

/**
 * 当前连接的 SSID (未连接返回 "") —— 设备遥测 (server deviceInfo) 数据源
 */
String wifiGetCurrentSSID();

/**
 * 当前信号强度 dBm (未连接返回 0)
 */
int32_t wifiGetRSSI();

/**
 * 是否处于「曾连上后掉线 (或首轮放弃) 的退避重连」状态
 * 用于 LED 慢闪区分配网快闪 (主固件 loop 中指示)
 */
bool wifiIsReconnecting();

/**
 * 本轮掉线以来已发起的重连尝试次数 (连上即清零, 新一轮掉线重新计数)
 * 改进点 8 遥测字段的数据源: App 离线横幅「已尝试 N 次」
 */
uint32_t wifiGetReconnectCount();
