<script setup lang="ts">
/**
 * 登录页（设计板 22 五态 / 设计规范 v1.1.29 §5.6，方案-登录注册与手机白名单 §4）
 *
 * 状态：默认 / 校验错误 / 账号或密码错误 / 提交中 / 表单级错误。
 * - 校验错误：字段级就地报错（红框 + 20px 固定槽行内文案），不弹 toast
 * - 账号或密码错误：server 业务码 AUTH_FAILED → 标在密码字段（设计板 22 态三，不清空手机号）
 * - 非白名单：PHONE_NOT_ALLOWED → 标在手机号字段；其余服务端/网络错误：表单级红底条
 * - 提交中：按钮转指示器 +「登录中…」，整表禁用防重复提交
 * - 导航：左上角返回键一键退回首页改用扫码加入；支持 query phone（注册页带回）；
 *   无 query 时回填 LAST_LOGIN_PHONE（只存号码不存密码）
 * - 成功：写 LAST_LOGIN_PHONE → applyOwnerAuth 落身份 → reLaunch 首页
 * 无协议勾选（自用场景，设计定义补全 D-04）。
 */
import { onLoad } from '@dcloudio/uni-app';
import { computed, reactive, ref } from 'vue';
import { authErrorOf, loginByPassword } from '@/api/auth';
import { CACHE_KEY } from '@/constants/cache';
import { applyOwnerAuth } from '@/utils/family';
import { getIcon } from '@/utils/icons';
import { ensureKeepAliveSynced } from '@/utils/keepalive';
import { storage } from '@/utils/storage';

const PHONE_RE = /^1[3-9]\d{9}$/;

const phone = ref('');
const password = ref('');
const errors = reactive<{ phone?: string; password?: string }>({});
const formError = ref('');
const submitting = ref(false);

const brandIcon = computed(() => getIcon('device', 'primary'));
const errorIcon = computed(() => getIcon('error', 'danger'));

/** 路由预填：注册页「去登录」带回已填号码；直开时回填上次登录手机号 */
onLoad((options) => {
  const query = (options ?? {}) as { phone?: string };
  if (query.phone) {
    phone.value = cleanPhone(query.phone);
  }
  else {
    phone.value = cleanPhone(String(storage.get<string>(CACHE_KEY.LAST_LOGIN_PHONE) || ''));
  }
});

/** 手机号清洗：去空格与横线（server 端同步清洗，双保险） */
function cleanPhone(raw: string): string {
  return String(raw ?? '').replace(/[\s-]/g, '');
}

function validate(): boolean {
  const clean = cleanPhone(phone.value);
  errors.phone = PHONE_RE.test(clean) ? '' : '请输入正确的 11 位手机号';
  errors.password = password.value ? '' : '请输入密码';
  return !errors.phone && !errors.password;
}

/** 输入即清该字段错误 + 表单级错误（错误只在提交时重新判定） */
function onEdit(field: 'phone' | 'password') {
  errors[field] = '';
  formError.value = '';
}

async function onSubmit() {
  if (submitting.value)
    return;
  formError.value = '';
  if (!validate())
    return;
  submitting.value = true;
  try {
    const data = await loginByPassword(cleanPhone(phone.value), password.value);
    // 记住手机号（仅号码，绝不存密码）→ 写 Owner 身份（多端登录补配对占位）→ 回首页
    storage.set(CACHE_KEY.LAST_LOGIN_PHONE, cleanPhone(phone.value));
    applyOwnerAuth(data);
    // 壳轮询配置立即对齐（token 刚落盘，登录不重跑 App onLaunch）
    ensureKeepAliveSynced();
    uni.showToast({ title: '登录成功', icon: 'success' });
    setTimeout(() => uni.reLaunch({ url: '/pages/home/index' }), 600);
  }
  catch (err) {
    const authErr = authErrorOf(err);
    if (authErr.code === 'AUTH_FAILED') {
      errors.password = '手机号或密码不正确';
    }
    else if (authErr.code === 'PHONE_NOT_ALLOWED') {
      errors.phone = authErr.message || '该手机号未在所有者白名单内';
    }
    else {
      formError.value = authErr.message || '网络异常，请稍后重试';
    }
  }
  finally {
    submitting.value = false;
  }
}

function onForgot() {
  if (submitting.value)
    return;
  uni.showModal({
    title: '忘记密码',
    content: '请联系服务器管理员在服务器上执行密码重置命令恢复访问；重置后所有已登录设备会退出，需用新密码重新登录。',
    showCancel: false,
    confirmText: '知道了',
  });
}

function goBack() {
  // 从首页未登录态进入（navigateTo 压栈）→ 直接返回；直开本页无栈则回首页
  if (getCurrentPages().length > 1) {
    uni.navigateBack();
  }
  else {
    uni.reLaunch({ url: '/pages/home/index' });
  }
}

function goRegister() {
  if (submitting.value)
    return;
  // redirectTo 不叠栈：登录 ⇄ 注册反复切换不产生重复页面（左上角返回一步到位）
  uni.redirectTo({ url: '/pages/register/index' });
}
</script>

<template>
  <view class="page">
    <!-- 左上角返回键（v1.1.29 新增：从首页未登录态进入后可一键退回扫码加入） -->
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
      <text class="card__title">欢迎回来</text>
      <text class="card__subtitle">仅限家庭所有者登录，管理设备与分享</text>

      <view class="card__fields">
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
          v-model="password"
          label="密码"
          password
          :maxlength="20"
          placeholder="请输入密码"
          :error="errors.password"
          :disabled="submitting"
          confirm-type="done"
          @update:model-value="onEdit('password')"
          @confirm="onSubmit"
        />
      </view>

      <view class="card__forgot">
        <text class="link" :class="{ 'link--muted': submitting }" @click="onForgot">忘记密码？</text>
      </view>

      <view v-if="formError" class="form-error">
        <image class="form-error__icon" :src="errorIcon" mode="aspectFit" />
        <text class="form-error__text">{{ formError }}</text>
      </view>

      <view class="card__submit">
        <AppButton size="cta" :disabled="submitting" @click="onSubmit">
          <view v-if="submitting" class="btn-spinner" />
          <text>{{ submitting ? '登录中…' : '登录' }}</text>
        </AppButton>
      </view>

      <view class="card__alt">
        <text class="card__alt-text" :class="{ 'card__alt-text--muted': submitting }">还没有所有者账号？</text>
        <text class="link link--alt" :class="{ 'link--muted': submitting }" @click="goRegister">立即注册</text>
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

/* 品牌区（设计板 22 v1.1.39 方案 A：外晕 top130 / 名称 top212 / 卡 y252；状态栏避让由
   page-layout 承担，这里不再叠加 var(--status-bar-height)，修复双重避让） */
.brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: rpx(86);
}

.brand__halo {
  display: flex;
  align-items: center;
  justify-content: center;
  width: rpx(80);
  height: rpx(80);
  background-color: rgba($color-primary-soft, 0.45);
  border-radius: 50%;
}

.brand__circle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: rpx(64);
  height: rpx(64);
  background-color: $color-primary-soft;
  border-radius: 50%;
}

.brand__icon {
  width: rpx(32);
  height: rpx(32);
}

.brand__name {
  display: block;
  margin-top: rpx(12);
  font-size: rpx(12);
  font-weight: 500;
  letter-spacing: rpx(2);
  color: $color-text-secondary;
}

/* 白卡（设计板 22 方案 A：卡顶 252 / h378，同页各状态共用同一外框） */
.card {
  margin: rpx(23) rpx(20) 0;
  padding: rpx(20) rpx(24);
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: rpx(20);
}

.card__title {
  display: block;
  font-size: rpx(23);
  font-weight: 700;
  color: $color-text-primary;
}

.card__subtitle {
  display: block;
  margin-top: rpx(8);
  font-size: rpx(13);
  color: $color-text-secondary;
}

.card__fields {
  margin-top: rpx(18);
}

.card__forgot {
  display: flex;
  justify-content: flex-end;
  margin-top: rpx(2);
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
  margin-top: rpx(12);
}

/* 提交中指示器（设计板 22：14px 旋转环，整表禁用防重复提交） */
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

  // 提交中链接置灰不可点（设计板 22 提交中态）
  &--muted {
    color: $color-text-muted;
  }

  &--alt {
    font-size: rpx(13);
    font-weight: 600;
  }
}
</style>
