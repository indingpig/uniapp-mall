<script setup lang="ts">
/**
 * 全局底部动作条（配套 utils/appSheet.ts 的 showAppSheet，用法见该文件）
 *
 * 替代 uni.showActionSheet：底部面板 + 选项列表，点选项回传下标，点遮罩
 * 取消（-1）。遮罩与 AppModal 同口径（z-200 + $color-mask）；底部安全区用
 * env(safe-area-inset-bottom)（仅 Android/iOS 底部避让，符合项目约定）。
 * 需在会弹层的页面模板挂一次 <AppSheet />（本目录自动注册，零 import）。
 */
import { onHide } from '@dcloudio/uni-app';
import { resolveAppSheet, appSheetState as state } from '@/utils/appSheet';

// 页面隐藏（跳转/返回/切 tab）时按取消收口：状态是模块级单例，不收口会
// 残留到下一个挂了 <AppSheet /> 的页面，把旧弹层渲染出来
onHide(() => resolveAppSheet(-1));
</script>

<template>
  <view v-if="state.visible" class="sheet-mask" @tap="resolveAppSheet(-1)">
    <view class="sheet-panel" @tap.stop>
      <view
        v-for="(item, i) in state.items"
        :key="i"
        class="sheet-panel__item"
        @tap="resolveAppSheet(i)"
      >
        <text class="sheet-panel__item-text">{{ item }}</text>
      </view>
    </view>
  </view>
</template>

<style scoped lang="scss">
.sheet-mask {
  @include mask-overlay($bottom: true);
}

.sheet-panel {
  width: 100%;
  padding: rpx(8) 0;
  padding-bottom: calc(rpx(8) + env(safe-area-inset-bottom));
  background-color: $color-card;
  border-radius: rpx(20) rpx(20) 0 0;

  &__item {
    display: flex;
    align-items: center;
    justify-content: center;
    height: rpx(54);

    /* 相邻选项之间发丝分割线（首项无线） */
    &:not(:first-child) {
      border-top: 1px solid $color-divider;
    }
  }

  &__item-text {
    font-size: rpx(16);
    color: $color-text-primary;
  }
}
</style>
