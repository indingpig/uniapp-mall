<script setup lang="ts">
/**
 * 全局确认/提示/输入弹框（配套 utils/appModal.ts 的 showAppModal /
 * showAppModalInput，用法见该文件）
 *
 * 替代 uni.showModal 的全部场景（editable 输入弹框含内）。视觉沿用项目弹层
 * 统一口径（各页手写 .mask 同款）：z-200 遮罩 + $color-mask + 白卡，点遮罩
 * = 取消，卡片 @tap.stop 阻断。需在会弹框的页面模板挂一次 <AppModal />
 * （本目录自动注册，零 import）。
 *
 * 按钮复用 AppButton（事件经原生 button 透传）：取消 = secondary；确认 =
 * primary，danger 时 danger-outline（对应原 confirmColor: colors.danger）。
 * editable 模式：正文区变输入框（初始值取 content），确认时把输入内容随
 * resolveAppModal 回传服务层。
 */
import { onHide } from '@dcloudio/uni-app';
import { ref, watch } from 'vue';
import { colors } from '@/constants/colors';
import { resolveAppModal, appModalState as state } from '@/utils/appModal';

const inputValue = ref('');

// 每次打开用 content（editable 模式下的初始值）重置输入框
watch(() => state.visible, (visible) => {
  if (visible)
    inputValue.value = state.content;
});

// 页面隐藏（跳转/返回/切 tab）时按取消收口：状态是模块级单例，不收口会
// 残留到下一个挂了 <AppModal /> 的页面，把旧弹框渲染出来
onHide(() => resolveAppModal(false));

function onConfirm() {
  resolveAppModal(true, inputValue.value);
}
</script>

<template>
  <view v-if="state.visible" class="mask" @tap="resolveAppModal(false)">
    <view class="modal-card" @tap.stop>
      <text class="modal-card__title">{{ state.title }}</text>
      <text v-if="state.content && !state.editable" class="modal-card__content">
        {{ state.content }}
      </text>
      <input
        v-if="state.editable"
        v-model="inputValue"
        class="modal-card__input"
        :placeholder="state.placeholderText"
        :placeholder-style="`color: ${colors.muted}`"
        :focus="state.editable"
        confirm-type="done"
      >
      <view class="modal-card__actions">
        <AppButton
          v-if="state.showCancel"
          class="flex-1"
          variant="secondary"
          size="quick"
          @tap="resolveAppModal(false)"
        >
          {{ state.cancelText }}
        </AppButton>
        <AppButton
          class="flex-1"
          :variant="state.danger ? 'danger-outline' : 'primary'"
          size="quick"
          @tap="onConfirm"
        >
          {{ state.confirmText }}
        </AppButton>
      </view>
    </view>
  </view>
</template>

<style scoped lang="scss">
.mask {
  @include mask-overlay;
}

/* flex-col + gap 控距：<text> 在 H5 为 inline，垂直间距不走 margin */
.modal-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: rpx(8);
  width: rpx(334);
  padding: rpx(24) rpx(20) rpx(20);
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: rpx(20);

  &__title {
    font-size: rpx(18);
    font-weight: 700;
    color: $color-text-primary;
    text-align: center;
  }

  &__content {
    font-size: rpx(13);
    line-height: 1.6;
    color: $color-text-secondary;
    text-align: center;
  }

  /* 输入框（join-dialog__field 同口径：h48 + 发丝线描边） */
  &__input {
    @include field-input;
  }

  &__actions {
    display: flex;
    gap: rpx(10);
    width: 100%;
    margin-top: rpx(10);
  }
}
</style>
