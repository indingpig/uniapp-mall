<script setup>
import { onHide, onLaunch, onShow } from '@dcloudio/uni-app';
import { syncHmsPushToken } from '@/utils/hmsPush';
import { isKeepAliveEnabled, setKeepAliveForeground, startKeepAlive, syncKeepAliveConfig } from '@/utils/keepalive';
import { setAppForeground } from '@/utils/notify';
import { hasLocalPairing } from '@/utils/storage';

onLaunch(() => {
  console.warn('App Launch');
  // 冷启先把前台态同步给原生壳（评审 5.3）：防止壳 WS 的 init(status='crying')
  // 补响抢在 onShow 之前到达时，前台门控还没立起来而误弹通知。
  // 开机 BootReceiver 拉起的壳不走本文件，不受影响
  setKeepAliveForeground(true);
  // 后台保活（Android 前台服务）：开关打开且已配对时随启动拉起。
  // START_STICKY 重建进程后 JS 运行时不会自动恢复——用户点常驻通知回到 App，
  // 这里负责把服务与 WebSocket 全链路重新拉起
  if (isKeepAliveEnabled() && hasLocalPairing()) {
    startKeepAlive();
  }
  // HMS 离线推送 Token 冷启同步（阶段二）：onLaunch 走的是 startKeepAlive 而
  // 非 ensureKeepAliveSynced，已登录老用户升级新基座后只有这里能触发首次上报
  // （幂等；非华为机/未登录静默跳过）
  syncHmsPushToken();
});

// 前后台标记：哭声通知只在后台发（前台由页面内铃声/状态卡承担提醒）。
// 同步给原生壳（方案-原生壳WebSocket秒级推送 §2.3）：前台时壳侧门控静默，
// 退后台壳接管秒级告警——同一份前后台真值喂 JS 与原生两层
onShow(() => {
  setAppForeground(true);
  setKeepAliveForeground(true);
});
onHide(() => {
  setAppForeground(false);
  setKeepAliveForeground(false);
  // 退后台时顺手同步壳连接配置（pushNotify/凭据的最终一道收口，防改完即被杀）
  syncKeepAliveConfig();
});
</script>

<style lang="scss">
@use '@/styles/utilities.scss';

page {
  /* 页面底色与正文色走 styles/uni.scss token（此前写死 #f4ede0/#1f1f1f，与 $color-bg / $color-text-primary 不一致） */
  background-color: $color-bg;
  font-family: $font-family-base;
  color: $color-text-primary;
  font-size: 30rpx;
  line-height: 1.4;
}

/* uni 内置浮层（ActionSheet/Modal/Toast）挂在 page 外，不继承页面字体，显式对齐项目字体栈 */
uni-actionsheet,
uni-modal,
uni-toast {
  font-family: $font-family-base;
}
</style>
