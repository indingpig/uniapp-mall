import { dirname } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { defineManifestConfig } from '@uni-helper/vite-plugin-uni-manifest';
import { loadEnv } from 'vite';

// 解析当前构建 mode（优先 --mode/-m 参数，次选 NODE_ENV）
function resolveEnvMode(): string {
  const idx = process.argv.findIndex(arg => arg === '--mode' || arg === '-m');
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  const eq = process.argv.find(arg => arg.startsWith('--mode='));
  if (eq) {
    return eq.slice('--mode='.length);
  }
  return process.env.NODE_ENV === 'production' ? 'production' : 'development';
}

const configDir = dirname(fileURLToPath(import.meta.url));
const env = loadEnv(resolveEnvMode(), configDir);
const mpWeixinAppId = env.VITE_MP_WEIXIN_APPID || process.env.VITE_MP_WEIXIN_APPID || '';

export default defineManifestConfig({
  'name': '宝宝监护器',
  'appid': '__UNI__F18597F',
  'description': '婴儿监护器 - 实时监测宝宝状态',
  'versionName': '1.0.2',
  'versionCode': '102',
  'transformPx': false,
  // 应用默认语言：固定 zh-Hans，H5 端内置组件文案（ActionSheet 取消、Modal 按钮等）不随浏览器语言漂移
  'locale': 'zh-Hans',
  /* 5+App特有相关 */
  'app-plus': {
    usingComponents: true,
    nvueStyleCompiler: 'uni-app',
    compilerVersion: 3,
    splashscreen: {
      alwaysShowBeforeRender: true,
      waiting: true,
      autoclose: true,
      delay: 0,
    },
    /* 模块配置 */
    modules: {
      // 开启蓝牙模块（key 必须小写）
      bluetooth: {
        description: '用于扫描并连接宝宝监护器设备',
      },
      // 推送模块：本地通知（哭声后台提醒，uni.createPushMessage 纯本地，无需个推服务）
      Push: {
        description: '本地通知（哭声后台提醒）',
      },
      // 扫码模块：扫描 WiFi 二维码，一次填入 SSID 与密码
      Barcode: {
        description: '扫描 WiFi 二维码填入配网信息',
      },
    },
    /* 应用发布信息 */
    distribute: {
      /* android打包配置 */
      android: {
        permissions: [
          '<uses-permission android:name="android.permission.CHANGE_NETWORK_STATE"/>',
          '<uses-permission android:name="android.permission.MOUNT_UNMOUNT_FILESYSTEMS"/>',
          '<uses-permission android:name="android.permission.VIBRATE"/>',
          '<uses-permission android:name="android.permission.ACCESS_WIFI_STATE"/>',
          '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>',
          '<uses-permission android:name="android.permission.CHANGE_WIFI_STATE"/>',
          '<uses-permission android:name="android.permission.WAKE_LOCK"/>',
          '<uses-permission android:name="android.permission.WRITE_SETTINGS"/>',
          // 蓝牙权限（用于设备配对）
          '<uses-permission android:name="android.permission.BLUETOOTH"/>',
          '<uses-permission android:name="android.permission.BLUETOOTH_ADMIN"/>',
          // BLE 扫描需要定位权限（Android 6+）
          '<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/>',
          '<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION"/>',
          // Android 12+ 蓝牙权限
          '<uses-permission android:name="android.permission.BLUETOOTH_SCAN"/>',
          '<uses-permission android:name="android.permission.BLUETOOTH_CONNECT"/>',
          // 通知运行时权限（Android 13+ 弹通知必需）
          '<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>',
          // 后台保活（uts-keepalive 前台服务 + 电池优化白名单）
          '<uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>',
          // Android 14+ 要求前台服务声明类型权限（插件 manifest 亦声明，双保险）。
          // 类型是 connectedDevice 而非 dataSync：后者受 Android 15 的 24h 内 6 小时
          // 超时限制，且禁止从 BOOT_COMPLETED 启动（开机自启会失败）
          '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE"/>',
          // connectedDevice 类型的前置权限（需声明 CHANGE_NETWORK_STATE 或
          // CHANGE_WIFI_STATE 之一，本文件上方两条已声明，此处留注释说明依赖关系）
          // 开机自启：重启后把前台服务拉回来（常驻通知会显示「监护已中断」，需点开应用恢复连接）
          '<uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED"/>',
          // 电池优化白名单申请弹窗（REQUEST_IGNORE_BATTERY_OPTIMIZATIONS intent）
          '<uses-permission android:name="android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"/>',
          // 扫码填入 WiFi（uni.scanCode）
          '<uses-permission android:name="android.permission.CAMERA"/>',
          // 声明使用 BLE 功能（Google Play 要求，普通 BLE 设备不需要硬件过滤）
          '<uses-feature android:name="android.hardware.bluetooth_le" android:required="true"/>',
        ],
        // <uses-permission android:name="android.permission.BLUETOOTH"/> <uses-permission android:name="android.permission.BLUETOOTH_ADMIN"/> <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" /> <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/> <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />
      },
      /* ios打包配置
         本期不打包 iOS：Apple Developer 账号 + 证书/描述文件维护成本高于收益。
         appid 留空即表示不启用 iOS 打包（原值 com.sheldon.babycry 已移除）。
         注意：代码层面仍保持跨平台兼容（uni.xxx API + 条件编译），将来要上 iOS
         时只需回填 appid 与证书，不需要改业务代码。 */
      ios: {
        appid: '',
        // 证书密码（创建 .p12 时设置的）
        password: '',
        // 证书文件路径（放在 uniapp/ 根目录下）
        p12: 'ios_distribution.p12',
        // 描述文件路径
        mobileprovision: 'ios_distribution.mobileprovision',
        // 隐私权限描述（麦克风权限必须，因为涉及录音功能）
        privacyDescription: {
          NSPhotoLibraryUsageDescription: '用于保存宝宝状态截图',
          NSMicrophoneUsageDescription: '用于监测宝宝哭声',
          NSBluetoothAlwaysUsageDescription: '用于蓝牙扫描并连接宝宝监护器设备',
          NSBluetoothPeripheralUsageDescription: '用于与宝宝监护器设备通信',
          NSCameraUsageDescription: '用于扫描 WiFi 二维码，自动填入配网信息',
          // 局域网直连开发板（采集页连 ws://babycry.local 或板子 IP）
          NSLocalNetworkUsageDescription: '用于连接同一局域网内的宝宝监护器设备进行数据采集',
        },
      },
      /* 应用图标：路径相对「HBuilderX 导入的项目根」（uniapp/）解析，不是 src/；
         图标在 uniapp/icons/app/（设计源图在 src/design/appIcon/） */
      icons: {
        android: {
          hdpi: 'icons/app/icon-72x72.png',
          xhdpi: 'icons/app/icon-96x96.png',
          xxhdpi: 'icons/app/icon-144x144.png',
          xxxhdpi: 'icons/app/icon-192x192.png',
        },
        ios: {
          appstore: 'icons/app/icon-1024x1024.png',
          iphone: {
            'app@2x': 'icons/app/icon-120x120.png',
            'app@3x': 'icons/app/icon-180x180.png',
            'spotlight@2x': 'icons/app/icon-80x80.png',
            'spotlight@3x': 'icons/app/icon-120x120.png',
            'settings@2x': 'icons/app/icon-58x58.png',
            'settings@3x': 'icons/app/icon-87x87.png',
            'notification@2x': 'icons/app/icon-40x40.png',
            'notification@3x': 'icons/app/icon-60x60.png',
          },
        },
      },
      /* SDK配置 */
      sdkConfigs: {},
    },
  },
  /* 快应用特有相关 */
  'quickapp': {},
  /* 小程序特有相关 */
  'mp-weixin': {
    // 从本地环境变量读取（推荐填在被 .gitignore 忽略的 uniapp/.env.local），未配置时留空
    appid: mpWeixinAppId,
    setting: {
      urlCheck: false,
    },
    usingComponents: true,
    darkmode: true,
    themeLocation: 'theme.json',
    /* 微信小程序蓝牙授权说明；插件类型未收录 scope.bluetooth，故断言为宽 Record */
    permission: {
      'scope.bluetooth': {
        desc: '用于扫描并连接宝宝监护器设备',
      },
    } as Record<string, { desc: string }>,
  },
  'mp-alipay': {
    usingComponents: true,
  },
  'mp-baidu': {
    usingComponents: true,
  },
  'mp-toutiao': {
    usingComponents: true,
  },
  'h5': {
    darkmode: true,
    themeLocation: 'theme.json',
  },
  'uniStatistics': {
    enable: false,
  },
  'vueVersion': '3',
});
