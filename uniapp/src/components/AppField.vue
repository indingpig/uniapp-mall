<script setup lang="ts">
/**
 * 登录/注册输入块（设计规范 v1.1.29 §5.6，设计板 22/23）
 *
 * 关键规则——固定 82 节距 = 58 输入框 + 24 槽（含上下留白）：
 * 错误文案只占预留槽，校验前后高度一致、输入不跳；无内容时槽位留空不压缩。
 * 错误态：#F8E3DE 底 + #D96A5B 描边 + 标签转红 + 槽内 13px ic-error + 12px 红字，
 * 就地展示不弹 toast。提交中整表禁用：#F5EFE6 底 + #A39B8C 文字（设计板 22-提交中）。
 * 眼睛：外包 44×44 透明触控热区（规范触控底线）；明文展开态染深绿 #55823F，
 * 密文态 #B3AB9D（v1.1.29）；disabled 时不可切换。confirm-type/@confirm 透传，
 * 供键盘右下角直接提交表单。
 *
 * @example
 *   <AppField v-model="phone" label="手机号" input-type="number" :maxlength="11"
 *             :error="errors.phone" :disabled="submitting" @update:model-value="errors.phone = ''" />
 *   <AppField v-model="password" label="密码" password confirm-type="done" @confirm="onSubmit"
 *             :error="errors.password">
 *     <template #label-right><text class="pwd-rule">8–20 位，字母 + 数字</text></template>
 *     <template #aux>…密码强度条…</template>
 *   </AppField>
 */
import { computed, ref } from 'vue';
import { colors } from '@/constants/colors';
import { getIcon } from '@/utils/icons';

interface Props {
  label: string;
  modelValue?: string;
  placeholder?: string;
  /** uni input 键盘类型（密码掩码走独立 password 开关） */
  inputType?: 'text' | 'number';
  /** 密码框：掩码显示 + 右侧眼睛切换明文 */
  password?: boolean;
  /** 字段级错误文案（占 20px 槽；空 = 正常态，槽位留空） */
  error?: string;
  /** 提交中禁用：整块变 #F5EFE6 底 + #A39B8C 文字 */
  disabled?: boolean;
  maxlength?: number;
  /** 键盘右下角按钮类型（如 done = 直达提交） */
  confirmType?: 'done' | 'send' | 'search' | 'next' | 'go';
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: '',
  placeholder: '',
  inputType: 'text',
  password: false,
  error: '',
  disabled: false,
  maxlength: 20,
  confirmType: undefined,
});

const emit = defineEmits<{
  'update:modelValue': [value: string];
  'confirm': [event: { detail: { value: string } }];
}>();

const showPwd = ref(false);

/** 密文 #B3AB9D / 明文展开态染深绿 #55823F（设计规范 v1.1.29 §5.6） */
const eyeIcon = computed(() => getIcon('eye', showPwd.value ? 'primaryDeep' : 'muted'));
const errorIcon = computed(() => getIcon('error', 'danger'));
/** uni input 占位色只能走内联样式字符串，色值取自 TS 侧色源 */
const placeholderStyle = `color: ${colors.muted}; font-weight: 500;`;

function onInput(e: { detail: { value: string } }) {
  emit('update:modelValue', e.detail.value);
}

/** 切换明文：提交中禁用（防误触） */
function togglePwd() {
  if (props.disabled)
    return;
  showPwd.value = !showPwd.value;
}

function onConfirm(e: { detail: { value: string } }) {
  emit('confirm', e);
}
</script>

<template>
  <view class="field">
    <view
      class="field__box"
      :class="{ 'field__box--error': error, 'field__box--disabled': disabled, 'field__box--pwd': password }"
    >
      <view class="field__meta">
        <text class="field__label" :class="{ 'field__label--error': error }">{{ label }}</text>
        <slot name="label-right" />
      </view>
      <input
        class="field__input"
        :class="{ 'field__input--disabled': disabled }"
        :value="modelValue"
        :type="password ? 'text' : inputType"
        :password="password && !showPwd"
        :placeholder="placeholder"
        :placeholder-style="placeholderStyle"
        :maxlength="maxlength"
        :disabled="disabled"
        :confirm-type="confirmType"
        @input="onInput"
        @confirm="onConfirm"
      >
      <!-- 44×44 透明触控热区包住 18px 眼睛（规范触控底线，v1.1.29） -->
      <view v-if="password" class="field__eye-hit" @tap="togglePwd">
        <image class="field__eye" :src="eyeIcon" mode="aspectFit" />
      </view>
    </view>
    <!-- 固定 20px 槽：错误文案或 #aux 内容（如强度条），空则留白，保证节距恒定 -->
    <view class="field__slot">
      <view v-if="error" class="field__error">
        <image class="field__error__icon" :src="errorIcon" mode="aspectFit" />
        <text class="field__error__text">{{ error }}</text>
      </view>
      <slot v-else name="aux" />
    </view>
  </view>
</template>

<style scoped lang="scss">
.field {
  width: 100%;
}

.field__box {
  position: relative;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: rpx(4);
  height: rpx(58);
  padding: 0 rpx(14);
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: rpx(12);

  // 密码框给 18px 眼睛留位
  &--pwd {
    padding-right: rpx(46);
  }

  // 错误态：浅红底 + 红描边（标签/文字同步转红见下）
  &--error {
    background-color: $color-danger-soft;
    border-color: $color-danger;
  }

  // 提交中禁用（设计板 22）：底色变灰，描边不变
  &--disabled {
    background-color: $color-input-disabled;
  }
}

.field__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.field__label {
  font-size: rpx(11);
  font-weight: 500;
  color: $color-text-secondary;

  &--error {
    color: $color-danger;
  }
}

.field__input {
  height: rpx(22);
  font-size: rpx(15);
  font-weight: 500;
  color: $color-text-primary;

  &--disabled {
    color: $color-disabled;
  }
}

/* 44×44 透明热区：垂直居中贴右，内嵌 18px 眼睛；点按切换明密文 */
.field__eye-hit {
  position: absolute;
  top: 50%;
  right: rpx(1);
  width: rpx(44);
  height: rpx(44);
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
}

.field__eye {
  width: rpx(18);
  height: rpx(18);
}

// 固定槽位：58 框 + 24 槽(含上下留白) = 82 节距，任何状态下不伸缩；
// 报错行贴上沿（padding-top 4 + padding-bottom 6），远离下一输入框、贴近所属框
.field__slot {
  box-sizing: border-box;
  height: rpx(24);
  padding-top: rpx(4);
  padding-bottom: rpx(6);
  display: flex;
  align-items: flex-start;
}

.field__error {
  display: flex;
  align-items: center;
  gap: rpx(5);
  line-height: rpx(14);
}

.field__error__icon {
  flex-shrink: 0;
  width: rpx(13);
  height: rpx(13);
}

.field__error__text {
  font-size: rpx(12);
  color: $color-danger;
}
</style>
