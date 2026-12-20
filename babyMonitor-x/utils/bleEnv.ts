/**
 * 蓝牙环境差异开关（平台差异集中在此，页面文件内禁止条件编译指令）
 *
 * WEB 端使用模拟器（Phase 2 未迁 Web Bluetooth 真实适配器），进页面可自动扫描；
 * APP 端由 bin-bluetooth 提供原生能力，无手势限制，进页面即可自动扫描。
 */
// #ifdef WEB
import { BLE_MOCK_ENABLED } from '@/mock/ble-adapter';
// #endif

let autoBleOnMount = true;
// #ifdef WEB
autoBleOnMount = BLE_MOCK_ENABLED;
// #endif

export const AUTO_BLE_ON_MOUNT = autoBleOnMount;
