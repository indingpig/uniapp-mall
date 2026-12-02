<script setup lang="ts">
/**
 * 注册页（设计板 23 四态 / 设计规范 v1.1.29 §5.6，方案-登录注册与手机白名单 §4）
 *
 * 状态：默认 / 校验错误 / 手机号已注册 / 口令或白名单错误。
 * - 字段规则：称呼非空 ≤12 字；手机号 11 位（自动清洗空格横线）；后台口令非空；
 *   密码 8–20 位字母+数字；确认密码一致
 * - 手机号已注册（PHONE_REGISTERED）：标在手机号字段，同时密码槽展示强度条
 *   （弱/中/强 = 红/琥珀/绿；错误文案与强度条互斥，错误优先，规范 v1.1.29）
 * - 非白名单（PHONE_NOT_ALLOWED）→ 手机号字段；口令错误（SETUP_CODE_INVALID）
 *   → 后台口令字段；其余服务端/网络错误 → 表单级红底条，不清空已填字段
 * - PHONE_REGISTERED 后点「去登录」把已填手机号带回登录页
 * - 成功：写 LAST_LOGIN_PHONE → applyOwnerAuth 落身份 → reLaunch 首页
 * 新增左上角返回键；修复状态栏双重避让（page-layout 已避让，brand 不再叠加）。
 */
import { onLoad } from '@dcloudio/uni-app';
import { computed, reactive, ref } from 'vue';
import { authErrorOf, registerAccount } from '@/api/auth';
import { CACHE_KEY } from '@/constants/cache';
import { colors } from '@/constants/colors';
import { applyOwnerAuth } from '@/utils/family';
import { getIcon } from '@/utils/icons';
import { ensureKeepAliveSynced } from '@/utils/keepalive';
import { storage } from '@/utils/storage';

const PHONE_RE = /^1[3-9]\d{9}$/;

const name = ref('');
const phone = ref('');
const setupCode = ref('');
const password = ref('');
const confirm = ref('');
const errors = reactive<{ name?: string; phone?: string; setupCode?: string; password?: string; confirm?: string }>({});
const formError = ref('');
const submitting = ref(false);
/** server 返回手机号已注册 → 密码槽展示强度条（规范 5.6） */
const phoneTaken = ref(false);

const brandIcon = computed(() => getIcon('device', 'primary'));
const errorIcon = computed(() => getIcon('error', 'danger'));

/** 路由预填：无其他入口传参，预留与登录页一致的清洗口径 */
onLoad((options) => {
  const query = (options ?? {}) as { phone?: string };
  if (query.phone)
    phone.value = cleanPhone(query.phone);
});

/** 手机号清洗：去空格与横线（server 端同步清洗，双保险） */
function cleanPhone(raw: string): string {
  return String(raw ?? '').replace(/[\s-]/g, '');
}

/* 强度条：三档 弱/中/强 = 红/琥珀/绿；线用语义色、字用对应深色（设计板 23） */
const STRENGTH_META = [
  { label: '弱', line: colors.danger, ink: colors.dangerInk },
  { label: '中', line: colors.amber, ink: colors.amberInk },
  { label: '强', line: colors.primary, ink: colors.primaryDeep },
] as const;

const pwdScore = computed(() => {
  const p = password.value;
  if (!p)
    return 0;
  const hasLetter = /[a-z]/i.test(p);
  const hasDigit = /\d/.test(p);
  if (p.length >= 12 && hasLetter && hasDigit)
    return 3;
  if (p.length >= 8 && hasLetter && hasDigit)
    return 2;
  return 1;
});

const strength = computed(() => STRENGTH_META[pwdScore.value - 1] ?? null);

function validate(): boolean {
  errors.name = name.value.trim() ? '' : '请输入你的称呼';
  errors.phone = PHONE_RE.test(cleanPhone(phone.value)) ? '' : '请输入正确的 11 位手机号';
  errors.setupCode = setupCode.value ? '' : '请输入后台口令';
  errors.password = password.value.length >= 8 && password.value.length <= 20 && /[a-z]/i.test(password.value) && /\d/.test(password.value)
    ? ''
    : '密码需 8–20 位，含字母和数字';
  errors.confirm = !confirm.value ? '请再次输入密码' : (confirm.value === password.value ? '' : '两次输入的密码不一致');
  return !errors.name && !errors.phone && !errors.setupCode && !errors.password && !errors.confirm;
}

function onEdit(field: 'name' | 'phone' | 'setupCode' | 'password' | 'confirm') {
  errors[field] = '';
  formError.value = '';
  if (field === 'phone')
    phoneTaken.value = false;
}

async function onSubmit() {
  if (submitting.value)
    return;
  formError.value = '';
  if (!validate())
    return;
  submitting.value = true;
  try {
    const data = await registerAccount(name.value.trim(), cleanPhone(phone.value), password.value, setupCode.value);
    // 记住手机号（仅号码）→ 写 Owner 身份 → 回首页
    storage.set(CACHE_KEY.LAST_LOGIN_PHONE, cleanPhone(phone.value));
    applyOwnerAuth(data);
    // 壳轮询配置立即对齐（token 刚落盘，注册不重跑 App onLaunch）
    ensureKeepAliveSynced();
    uni.showToast({ title: '注册成功', icon: 'success' });
    setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
  }
  catch (err) {
    const authErr = authErrorOf(err);
    if (authErr.code === 'PHONE_REGISTERED') {
      errors.phone = authErr.message || '该手机号已注册，请直接登录';
      phoneTaken.value = true;
    }
    else if (authErr.code === 'PHONE_NOT_ALLOWED') {
      errors.phone = authErr.message || '该手机号未在所有者白名单内';
    }
    else if (authErr.code === 'SETUP_CODE_INVALID') {
      errors.setupCode = authErr.message || '后台口令不正确';
    }
    else {
      formError.value = authErr.message || '网络异常，请稍后重试';
    }
  }
  finally {
    submitting.value = false;
  }
}

function goBack() {
  // 登录页 → 注册页是 navigateTo 压栈进入时直接返回；直开注册页（无栈）则回首页
  if (getCurrentPages().length > 1) {
    uni.navigateBack();
  }
  else {
    uni.reLaunch({ url: '/pages/home/index' });
  }
}

function goLogin() {
  if (submitting.value)
    return;
  // PHONE_REGISTERED 引导登录时把已填手机号带回（方案 §4）；redirectTo 避免登录页重复压栈
  const carried = cleanPhone(phone.value);
  uni.redirectTo({ url: carried ? `/pages/login/index?phone=${encodeURIComponent(carried)}` : '/pages/login/index' });
}
</script>

<template>
  <view class="page">
    <!-- 左上角返回键（v1.1.29 新增） -->
    <view class="nav-back flex items-center justify-center" @tap="goBack">
      <image class="nav-back__icon" :src="getIcon('chevron-left', 'ink')" mode="aspectFit" />
    </view>

    <view class="brand">
      <view class="brand__halo">
        <view class="brand__circle">
          <image class="brand__icon" :src="brandIcon" mode="aspectFit" />
        </view>
      </view>
      <text class="brand__name">宝宝监护器</text>
    </view>

    <view class="card">
      <text class="card__title">开通所有者账号</text>
      <text class="card__subtitle">需使用白名单手机号与服务器后台口令</text>

      <view class="card__fields">
        <AppField
          v-model="name"
          label="你的称呼"
          :maxlength="12"
          placeholder="家人如何称呼你"
          :error="errors.name"
          :disabled="submitting"
          @update:model-value="onEdit('name')"
        />
        <!-- maxlength 放宽到 15：容忍通讯录粘贴「138 0013 8000」等带空格/横线形态，
             提交/校验前由 cleanPhone 归一（11 会把 13 字符粘贴截成 9 位数字） -->
        <AppField
          v-model="phone"
          label="手机号"
          input-type="number"
          :maxlength="15"
          placeholder="请输入白名单手机号"
          :error="errors.phone"
          :disabled="submitting"
          @update:model-value="onEdit('phone')"
        />
        <AppField
          v-model="setupCode"
          label="后台口令"
          password
          :maxlength="64"
          placeholder="请输入后台口令"
          :error="errors.setupCode"
          :disabled="submitting"
          @update:model-value="onEdit('setupCode')"
        >
          <template #label-right>
            <text class="field-hint">由服务器管理员提供</text>
          </template>
        </AppField>
        <AppField
          v-model="password"
          label="密码"
          password
          :maxlength="20"
          placeholder="请设置密码"
          :error="errors.password"
          :disabled="submitting"
          @update:model-value="onEdit('password')"
        >
          <template #label-right>
            <text class="field-hint">8–20 位，字母 + 数字</text>
          </template>
          <!-- 强度条占密码字段的 20px 槽（规范 5.6：仅「手机号已注册」态展示；
               与错误文案互斥，错误优先——82 节距只容得下二者之一） -->
          <template v-if="phoneTaken && strength && !errors.password" #aux>
            <view class="strength">
              <view class="strength__bars">
                <view
                  v-for="i in 3"
                  :key="i"
                  class="strength__seg"
                  :style="{ backgroundColor: i <= pwdScore ? strength.line : colors.divider }"
                />
              </view>
              <text class="strength__label" :style="{ color: strength.ink }">密码强度：{{ strength.label }}</text>
            </view>
          </template>
        </AppField>
        <AppField
          v-model="confirm"
          label="确认密码"
          password
          :maxlength="20"
          placeholder="请再次输入密码"
          :error="errors.confirm"
          :disabled="submitting"
          confirm-type="done"
          @update:model-value="onEdit('confirm')"
          @confirm="onSubmit"
        />
      </view>

      <view v-if="formError" class="form-error">
        <image class="form-error__icon" :src="errorIcon" mode="aspectFit" />
        <text class="form-error__text">{{ formError }}</text>
      </view>

      <view class="card__submit">
        <AppButton size="cta" :disabled="submitting" @click="onSubmit">
          <view v-if="submitting" class="btn-spinner" />
          <text>{{ submitting ? '注册中…' : '注册并登录' }}</text>
        </AppButton>
      </view>

      <view class="card__alt">
        <text class="card__alt-text" :class="{ 'card__alt-text--muted': submitting }">已有账号？</text>
        <text class="link link--alt" :class="{ 'link--muted': submitting }" @click="goLogin">去登录</text>
      </view>
    </view>
  </view>
</template>

<style scoped lang="scss">
.page {
  @include page-layout;
  position: relative;
  min-height: 100vh;
  box-sizing: border-box;
  padding-bottom: calc(rpx(28) + env(safe-area-inset-bottom));
}

/* 返回键（v1.1.29：x16、状态栏下方 y56、40×40 热区 + 24px ic-chevron-left） */
.nav-back {
  position: absolute;
  top: calc(var(--status-bar-height) + rpx(12));
  left: rpx(16);
  z-index: 10;
  width: rpx(40);
  height: rpx(40);

  &__icon {
    width: rpx(24);
    height: rpx(24);
  }
}

/* 品牌区（设计板 23 v1.1.29：图标 top65（48 圆 + 24 ic-device，外晕 62）/ 名称 top130；
   状态栏避让由 page-layout 承担，这里不再叠加 var(--status-bar-height)，修复双重避让；
   小屏（卡 648 超出一屏）依赖 page-layout 的 overflow-y: auto 自然滚动） */
.brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: rpx(21);
}

.brand__halo {
  display: flex;
  align-items: center;
  justify-content: center;
  width: rpx(62);
  height: rpx(62);
  background-color: rgba($color-primary-soft, 0.45);
  border-radius: 50%;
}

.brand__circle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: rpx(48);
  height: rpx(48);
  background-color: $color-primary-soft;
  border-radius: 50%;
}

.brand__icon {
  width: rpx(24);
  height: rpx(24);
}

.brand__name {
  display: block;
  margin-top: rpx(17);
  font-size: rpx(12);
  font-weight: 500;
  letter-spacing: rpx(2);
  color: $color-text-secondary;
}

/* 白卡（设计板 23 v1.1.29：卡顶 155 / h648，5 字段 82 节距） */
.card {
  margin: rpx(14) rpx(20) 0;
  padding: rpx(20) rpx(24);
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: rpx(20);
}

.card__title {
  display: block;
  font-size: rpx(22);
  font-weight: 700;
  color: $color-text-primary;
}

.card__subtitle {
  display: block;
  margin-top: rpx(8);
  font-size: rpx(12.5);
  color: $color-text-secondary;
}

.card__fields {
  margin-top: rpx(18);
}

/* 字段标签行右侧的弱提示（后台口令来源 / 密码规则，10/400，不占错误槽，规范 5.6） */
.field-hint {
  font-size: rpx(10);
  color: $color-text-muted;
}

.form-error {
  display: flex;
  align-items: center;
  gap: rpx(8);
  margin-top: rpx(12);
  padding: rpx(10) rpx(12);
  background-color: $color-danger-soft;
  border-radius: rpx(8);
}

.form-error__icon {
  flex-shrink: 0;
  width: rpx(14);
  height: rpx(14);
}

.form-error__text {
  font-size: rpx(12.5);
  color: $color-danger;
}

.card__submit {
  margin-top: rpx(10);
}

.btn-spinner {
  width: rpx(14);
  height: rpx(14);
  border: rpx(2) solid rgba($color-white, 0.35);
  border-top-color: $color-white;
  border-radius: 50%;
  animation: auth-spin 0.8s linear infinite;
}

@keyframes auth-spin {
  to {
    transform: rotate(360deg);
  }
}

.card__alt {
  display: flex;
  justify-content: center;
  align-items: baseline;
  gap: rpx(4);
  margin-top: rpx(20);
}

.card__alt-text {
  font-size: rpx(13);
  color: $color-text-secondary;

  &--muted {
    color: $color-text-muted;
  }
}

.link {
  font-size: rpx(12.5);
  font-weight: 500;
  color: $color-primary-deep;

  &--muted {
    color: $color-text-muted;
  }

  &--alt {
    font-size: rpx(13);
    font-weight: 600;
  }
}

/* 密码强度条（设计板 23 手机号已注册态：3 段 62×3 间隙 4 + 右侧档位文字） */
.strength {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  height: 100%;
}

.strength__bars {
  display: flex;
  gap: rpx(4);
}

.strength__seg {
  width: rpx(62);
  height: rpx(3);
  border-radius: rpx(1.5);
}

.strength__label {
  font-size: rpx(11);
  font-weight: 500;
}
</style>
