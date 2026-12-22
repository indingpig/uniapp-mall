import { onMounted, ref } from 'vue';

/**
 * 微信小程序胶囊按钮避让高度（蒸汽模式版）
 *
 * 主壳页面使用 `navigationStyle: "custom"`，微信小程序端胶囊浮在内容上方需按实测位置避让；
 * Android / iOS / Web 端返回 0，继续使用 `var(--status-bar-height)` 自身避让。
 */
export function useCapsuleGap() {
  const capsuleTopGap = ref<number>(0);

  onMounted(() => {
    // #ifdef MP-WEIXIN
    try {
      const menuButton = uni.getMenuButtonBoundingClientRect();
      capsuleTopGap.value = Math.max(0, menuButton.bottom - 23);
    }
    catch { /* 非微信环境或 API 不可用 */ }
    // #endif
  });

  return { capsuleTopGap };
}
