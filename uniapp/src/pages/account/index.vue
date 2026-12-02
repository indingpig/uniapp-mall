<script setup lang="ts">
import { onShow } from '@dcloudio/uni-app';
import { computed, reactive, ref } from 'vue';
import { authErrorOf, changePassword } from '@/api/auth';
import { fetchFamilyOverview, updateProfileName } from '@/api/family';
import { CACHE_KEY } from '@/constants/cache';
import { colors } from '@/constants/colors';
import { avatarInitial, familyErrorMessage, getFamilyMember, getFamilyOwner, getFamilyRole, maskPhone, saveFamilyOwner, updateLocalMemberName, updateLocalOwnerName } from '@/utils/family';
import { getIcon } from '@/utils/icons';
import { storage } from '@/utils/storage';

/* ------------------------------------------------------------------ */
/*  账号管理 / 个人资料（设计板 29 owner / 30 member，v1.1.38）           */
/*  「看一眼 + 两个动作」：身份卡只读展示，可改的只有称呼与（owner）密码。 */
/*  成员无手机号无密码：身份卡第三行是加入时间，无修改密码入口。           */
/* ------------------------------------------------------------------ */

const familyRole = ref<'owner' | 'member' | 'none'>(getFamilyRole());

const isOwner = computed(() => familyRole.value === 'owner');
const pageTitle = computed(() => (isOwner.value ? '账号管理' : '个人资料'));
const roleBadgeText = computed(() => (isOwner.value ? '所有者' : '家庭成员'));

/** 称呼：本地缓存真值（改称呼成功后由 updateLocalOwnerName/MemberName 同步） */
const accountName = ref(getFamilyMember()?.name || getFamilyOwner()?.name || '');

/* 身份卡信息行（owner=脱敏手机号 / member=加入时间）与家庭关系卡 */
const phoneMasked = ref('');
const joinedAt = ref(0);
const ownerName = ref('');
const quotaUsed = ref(0);
const quotaMax = ref(6);

/** 手机号展示：overview 真值 → 本地缓存 → maskPhone(登录回填号) → 兜底「已绑定」 */
const phoneText = computed(() => {
  return phoneMasked.value
    || getFamilyOwner()?.phoneMasked
    || maskPhone(String(storage.get<string>(CACHE_KEY.LAST_LOGIN_PHONE) || ''))
    || '已绑定';
});

/** 成员加入时间 YYYY-MM-DD（设计板 30） */
function formatJoinedDate(ts: number): string {
  if (!ts)
    return '--';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const joinedDateText = computed(() => formatJoinedDate(joinedAt.value));

/** 家庭关系行右值：owner=N/6（进 19 分享管理）；member=「XX的家庭」只读无箭头 */
const familyValue = computed(() => {
  if (isOwner.value)
    return `${quotaUsed.value}/${quotaMax.value}`;
  return `${ownerName.value || '所有者'}的家庭`;
});

function refreshIdentity() {
  familyRole.value = getFamilyRole();
  accountName.value = getFamilyMember()?.name || getFamilyOwner()?.name || '';
  // 本地加入时间先兜底（成员进页首帧不闪「--」），overview 响应到达后再以服务端为准
  const localJoinedAt = getFamilyMember()?.joinedAt;
  if (localJoinedAt)
    joinedAt.value = localJoinedAt;
}

/** 总览：owner 拿 phoneMasked/配额（顺带回填本地缓存缺失的脱敏号）；member 拿 ownerName/self.joinedAt */
function refreshOverview() {
  fetchFamilyOverview().then((data) => {
    ownerName.value = data.ownerName || '';
    quotaUsed.value = data.quota.used;
    quotaMax.value = data.quota.max;
    if (data.role === 'owner') {
      phoneMasked.value = data.phoneMasked || '';
      const owner = getFamilyOwner();
      if (data.phoneMasked && owner && !owner.phoneMasked) {
        updateLocalOwnerPhone(data.phoneMasked);
      }
      // 多端称呼同步（审查修复）：另一台设备改过称呼 → 本机缓存与页面跟进
      if (data.ownerName && data.ownerName !== accountName.value) {
        accountName.value = data.ownerName;
        updateLocalOwnerName(data.ownerName);
      }
    }
    else if (data.self) {
      joinedAt.value = data.self.joinedAt;
      if (data.self.name && data.self.name !== accountName.value) {
        accountName.value = data.self.name;
        updateLocalMemberName(data.self.name);
      }
    }
  }).catch(() => {
    // 拉取失败保持本地值（页面数据本就来自本地缓存兜底）
  });
}

/** 仅补写本地缓存的脱敏号字段（不动 token/name） */
function updateLocalOwnerPhone(masked: string) {
  const owner = getFamilyOwner();
  if (owner) {
    saveFamilyOwner({ ...owner, phoneMasked: masked });
  }
}

onShow(() => {
  refreshIdentity();
  refreshOverview();
});

/* ------------------------------------------------------------------ */
/*  弹框 32 · 修改称呼（owner/member 共用，风格同 24 扫码称呼弹框）        */
/* ------------------------------------------------------------------ */

const QUICK_NAMES = ['爸爸', '妈妈', '奶奶', '爷爷', '外婆', '外公'];

const nameDialog = reactive({
  visible: false,
  submitting: false,
  name: '',
  error: '',
});

const inputPlaceholderStyle = `color: ${colors.muted}; font-weight: 500;`;

function openNameDialog() {
  nameDialog.name = accountName.value;
  nameDialog.error = '';
  nameDialog.visible = true;
}

function closeNameDialog() {
  if (nameDialog.submitting)
    return;
  nameDialog.visible = false;
}

function onNameDialogInput(e: { detail: { value: string } }) {
  nameDialog.name = e.detail.value;
  if (nameDialog.error)
    nameDialog.error = '';
}

function pickQuickName(qn: string) {
  if (nameDialog.submitting)
    return;
  nameDialog.name = qn;
  nameDialog.error = '';
}

/** 保存称呼：去空白校验非空 ≤12；无变化直接关；有变化调接口 → 同步本地 → 刷新 */
function submitNameDialog() {
  if (nameDialog.submitting)
    return;
  const name = nameDialog.name.trim();
  if (!name) {
    nameDialog.error = '请输入称呼';
    return;
  }
  if (name === accountName.value.trim()) {
    nameDialog.visible = false;
    return;
  }
  nameDialog.submitting = true;
  updateProfileName(name).then((res) => {
    // 以服务端返回的称呼为准（sanitizeName 收敛 ≤12 字后的真值）回写页面与本地缓存
    const finalName = res?.name || name;
    if (isOwner.value) {
      updateLocalOwnerName(finalName);
    }
    else {
      updateLocalMemberName(finalName);
    }
    accountName.value = finalName;
    nameDialog.submitting = false;
    nameDialog.visible = false;
    uni.showToast({ title: '称呼已更新', icon: 'none' });
  }).catch((e) => {
    nameDialog.submitting = false;
    uni.showToast({ title: familyErrorMessage(e), icon: 'none' });
  });
}

/* ------------------------------------------------------------------ */
/*  弹框 31 · 修改密码（仅所有者）                                        */
/* ------------------------------------------------------------------ */

const pwdDialog = reactive({
  visible: false,
  submitting: false,
  old: '',
  next: '',
  confirm: '',
  errors: { old: '', next: '', confirm: '' },
});

function openPwdDialog() {
  pwdDialog.old = '';
  pwdDialog.next = '';
  pwdDialog.confirm = '';
  pwdDialog.errors = { old: '', next: '', confirm: '' };
  pwdDialog.visible = true;
}

function closePwdDialog() {
  if (pwdDialog.submitting)
    return;
  pwdDialog.visible = false;
}

/** 新密码规则：8–20 位且同时含字母和数字（与 server validatePassword 同规则） */
function isValidPassword(v: string): boolean {
  return v.length >= 8 && v.length <= 20 && /[a-z]/i.test(v) && /\d/.test(v);
}

/** 提交前就地校验（AppField 错误槽展示，82 节距不跳高） */
function validatePwdForm(): boolean {
  const errors = { old: '', next: '', confirm: '' };
  if (!pwdDialog.old)
    errors.old = '请输入当前密码';
  if (!isValidPassword(pwdDialog.next))
    errors.next = '密码需 8–20 位，含字母和数字';
  else if (pwdDialog.next === pwdDialog.old)
    errors.next = '新密码不能与当前密码相同';
  if (pwdDialog.confirm !== pwdDialog.next)
    errors.confirm = '两次输入的新密码不一致';
  pwdDialog.errors = errors;
  return !errors.old && !errors.next && !errors.confirm;
}

function submitPwdDialog() {
  if (!validatePwdForm() || pwdDialog.submitting)
    return;
  pwdDialog.submitting = true;
  changePassword(pwdDialog.old, pwdDialog.next).then(() => {
    pwdDialog.submitting = false;
    pwdDialog.visible = false;
    // 服务端已保留当前会话并吊销其他设备；旧密错时错误只标旧密码框、不清新密码
    uni.showToast({ title: '密码已修改，其他设备需重新登录', icon: 'none' });
  }).catch((err) => {
    pwdDialog.submitting = false;
    const e = authErrorOf(err);
    if (e.code === 'AUTH_FAILED') {
      // 就地红框（弹框 31 错误态）：保留已填的新密码/确认密码不清空
      pwdDialog.errors = { ...pwdDialog.errors, old: '当前密码不正确' };
      return;
    }
    uni.showToast({ title: e.message || '修改失败，请稍后重试', icon: 'none' });
  });
}

/* ------------------------------------------------------------------ */
/*  导航                                                                */
/* ------------------------------------------------------------------ */

function goBack() {
  uni.navigateBack();
}

function goFamilyShare() {
  uni.navigateTo({ url: '/pages/family-share/index' });
}
</script>

<template>
  <view class="page">
    <!-- 吸顶单行导航栏：返回 + 动态标题（owner=账号管理 / member=个人资料） -->
    <view class="navbar sticky-top flex items-center">
      <view class="navbar__back flex items-center justify-center" @tap="goBack">
        <image class="navbar__back-icon" :src="getIcon('chevron-left', 'ink')" mode="aspectFit" />
      </view>
      <text class="navbar__title text-main font-semibold">{{ pageTitle }}</text>
    </view>

    <view class="flex flex-col flex-1 gap-3">
      <!-- ========= 身份卡（r20，上半部横排：左 56px 头像 + 右称呼/角色徽章） ========= -->
      <view class="card bg-card rounded-card-lg">
        <view class="identity flex items-center">
          <view class="identity__avatar rounded-full flex items-center justify-center shrink-0">
            <text class="identity__initial block">{{ avatarInitial(accountName || '家') }}</text>
          </view>
          <view class="identity__main flex flex-col ml-3 min-w-0 gap-1">
            <text class="identity__name text-main font-bold block">{{ accountName || (isOwner ? '所有者' : '家庭成员') }}</text>
            <view class="identity__badge rounded-pill self-start">
              <text class="identity__badge-text block">{{ roleBadgeText }}</text>
            </view>
          </view>
        </view>
        <view class="identity__divider" />
        <view class="identity__row flex items-center">
          <text class="identity__label text-secondary">{{ isOwner ? '手机号' : '加入时间' }}</text>
          <view class="flex-1" />
          <text class="identity__value text-main">{{ isOwner ? phoneText : joinedDateText }}</text>
        </view>
      </view>

      <!-- ========= 账号设置 / 个人设置卡 ========= -->
      <view class="group bg-card rounded-card">
        <text class="group__title text-main font-bold block">{{ isOwner ? '账号设置' : '个人设置' }}</text>
        <view class="row" @tap="openNameDialog">
          <text class="row-title text-main">修改称呼</text>
          <view class="flex-1" />
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
        <view v-if="isOwner" class="row" @tap="openPwdDialog">
          <text class="row-title text-main">修改密码</text>
          <view class="flex-1" />
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
      </view>

      <!-- ========= 家庭关系卡 ========= -->
      <view class="group bg-card rounded-card">
        <view v-if="isOwner" class="row" @tap="goFamilyShare">
          <text class="row-title text-main">家庭共享</text>
          <view class="flex-1" />
          <text class="row-value text-secondary">{{ familyValue }}</text>
          <image class="row-chevron" :src="getIcon('chevron-right', 'muted')" mode="aspectFit" />
        </view>
        <view v-else class="row">
          <text class="row-title text-main">所属家庭</text>
          <view class="flex-1" />
          <!-- 只读、无箭头（设计板 30） -->
          <text class="row-value text-secondary">{{ familyValue }}</text>
        </view>
      </view>

      <!-- ========= 底部脚注（11px 弱灰） ========= -->
      <text class="footnote text-secondary block">
        {{ isOwner ? '账号仅用于本家庭设备，不对外公开' : '你以家庭成员身份加入，无需注册账号' }}
      </text>
    </view>

    <!-- ========= 弹框 31 · 修改密码（仅所有者，334 宽白卡垂直居中） ========= -->
    <view v-if="pwdDialog.visible" class="mask" @tap="closePwdDialog">
      <view class="dialog" @tap.stop>
        <text class="dialog__title text-main block">修改密码</text>
        <text class="dialog__subtitle text-secondary block">验证旧密码后设置新密码</text>
        <view class="dialog__fields">
          <AppField
            v-model="pwdDialog.old"
            label="旧密码"
            password
            placeholder="请输入当前密码"
            :error="pwdDialog.errors.old"
            :disabled="pwdDialog.submitting"
            @update:model-value="pwdDialog.errors.old = ''"
          />
          <AppField
            v-model="pwdDialog.next"
            label="新密码"
            password
            placeholder="请设置新密码"
            :error="pwdDialog.errors.next"
            :disabled="pwdDialog.submitting"
            @update:model-value="pwdDialog.errors.next = ''"
          >
            <template #label-right>
              <text class="dialog__rule">8–20 位，字母 + 数字</text>
            </template>
          </AppField>
          <AppField
            v-model="pwdDialog.confirm"
            label="确认新密码"
            password
            placeholder="请再次输入新密码"
            confirm-type="done"
            :error="pwdDialog.errors.confirm"
            :disabled="pwdDialog.submitting"
            @update:model-value="pwdDialog.errors.confirm = ''"
            @confirm="submitPwdDialog"
          />
        </view>
        <view class="dialog__actions">
          <!-- flex-1 打在组件宿主上：mp-weixin 自定义组件宿主层吃不到 :deep，需直接挂类 -->
          <AppButton class="flex-1" variant="secondary" size="quick" :disabled="pwdDialog.submitting" @tap="closePwdDialog">
            取消
          </AppButton>
          <AppButton class="flex-1" size="quick" :disabled="pwdDialog.submitting" @tap="submitPwdDialog">
            {{ pwdDialog.submitting ? '保存中…' : '保存' }}
          </AppButton>
        </view>
      </view>
    </view>

    <!-- ========= 弹框 32 · 修改称呼（owner/member 共用，风格同 24 称呼弹框） ========= -->
    <view v-if="nameDialog.visible" class="mask" @tap="closeNameDialog">
      <view class="dialog" @tap.stop>
        <text class="dialog__title text-main block">修改称呼</text>
        <text class="dialog__subtitle text-secondary block">最多 12 个字，家人列表中会同步更新</text>
        <view class="name-field">
          <input
            class="name-field__input"
            :value="nameDialog.name"
            :maxlength="12"
            placeholder="输入称呼（最多 12 字）"
            :placeholder-style="inputPlaceholderStyle"
            :disabled="nameDialog.submitting"
            @input="onNameDialogInput"
          >
          <!-- 行内错误槽（固定 20px 不跳高） -->
          <view class="name-field__slot">
            <text v-if="nameDialog.error" class="name-field__error block">{{ nameDialog.error }}</text>
          </view>
        </view>
        <view class="quick-names">
          <view
            v-for="qn in QUICK_NAMES"
            :key="qn"
            class="quick-capsule rounded-pill flex items-center justify-center"
            :class="{ 'quick-capsule--active': nameDialog.name === qn }"
            @tap="pickQuickName(qn)"
          >
            <text class="quick-capsule__text">{{ qn }}</text>
          </view>
        </view>
        <view class="dialog__actions">
          <AppButton class="flex-1" variant="secondary" size="quick" :disabled="nameDialog.submitting" @tap="closeNameDialog">
            取消
          </AppButton>
          <AppButton class="flex-1" size="quick" :disabled="nameDialog.submitting" @tap="submitNameDialog">
            {{ nameDialog.submitting ? '保存中…' : '保存' }}
          </AppButton>
        </view>
      </view>
    </view>
  </view>
</template>

<style lang="scss">
page {
  background-color: $color-bg;
}
</style>

<style lang="scss" scoped>
.page {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: rpx(20); // 基础页边距（设计稿屏幕左右边距 20px）
  padding-top: 0; // 状态栏避让移入吸顶 navbar 自身
  min-height: 100vh;
  background-color: $color-bg;
}

/* ------------------------------------------------------------------ */
/*  导航行（单行导航，与 17/25/27 一致）                                  */
/* ------------------------------------------------------------------ */

.navbar {
  gap: 20rpx;
  padding: calc(var(--status-bar-height) + 32rpx) 0 20rpx;

  &__back {
    width: 56rpx;
    height: 56rpx;
  }

  &__back-icon {
    width: 40rpx;
    height: 40rpx;
  }

  &__title {
    font-size: 33rpx; // nav-title 17px
  }
}

/* ------------------------------------------------------------------ */
/*  身份卡（r20）                                                        */
/* ------------------------------------------------------------------ */

.card {
  padding: 32rpx;
  box-shadow: $shadow-card;
}

.identity {
  &__avatar {
    width: rpx(56); // 56px 浅绿正圆头像
    height: rpx(56);
    background-color: $color-primary-soft;
  }

  &__initial {
    font-size: rpx(20);
    font-weight: 600;
    color: $color-primary-deep;
  }

  &__name {
    font-size: rpx(20); // 20px Bold
  }

  &__badge {
    height: rpx(22);
    padding: 0 rpx(12);
    background-color: $color-primary-soft;

    // 所有者 62 / 家庭成员 74 由文案自然撑出，统一内边距即可
    &-text {
      font-size: rpx(11);
      font-weight: 500;
      color: $color-primary-deep;
      line-height: rpx(22);
    }
  }

  &__divider {
    height: 1px;
    margin-top: 24rpx;
    background-color: $color-divider;
  }

  &__row {
    padding-top: 24rpx;
  }

  &__label,
  &__value {
    font-size: 28rpx; // 14px
  }
}

/* ------------------------------------------------------------------ */
/*  分组卡与行                                                          */
/* ------------------------------------------------------------------ */

.group {
  box-shadow: $shadow-card;
}

.group__title {
  padding: 28rpx 32rpx 4rpx;
  font-size: 34rpx; // 17px Bold（同设备详情卡内组标题）
}

.row {
  @include list-row;
}

.row-title {
  font-size: 30rpx;
  font-weight: 500;
}

.row-value {
  font-size: 28rpx;
}

.row-chevron {
  width: 32rpx;
  height: 32rpx;
  margin-left: 8rpx;
}

.footnote {
  font-size: 22rpx; // 11px 弱灰
  text-align: center;
}

/* ------------------------------------------------------------------ */
/*  弹框基底（同 24 号加入弹框：遮罩 #00000059 + 白卡 w334 r20 垂直居中）  */
/* ------------------------------------------------------------------ */

.mask {
  position: fixed;
  inset: 0;
  z-index: 200; // 高于吸顶顶栏(.sticky-top z-100)
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: $color-mask;
}

.dialog {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  width: rpx(334);
  padding: rpx(24) rpx(20) rpx(20);
  background-color: $color-card;
  border: 1px solid $color-border;
  border-radius: rpx(20);

  &__title {
    font-size: rpx(18);
    font-weight: 700;
  }

  &__subtitle {
    margin-top: rpx(6);
    font-size: rpx(12.5);
    text-align: center;
  }

  &__rule {
    font-size: rpx(10);
    font-weight: 400;
    color: $color-text-muted;
  }

  &__fields {
    align-self: stretch;
    margin-top: rpx(16);
  }

  &__actions {
    display: flex;
    gap: rpx(10);
    width: 100%;
    margin-top: rpx(20);
    // 双按钮等宽由各 AppButton 上的 flex-1 原子类承担（mp-weixin 宿主层
    // 吃不到 :deep(.app-btn)，scoped 穿透在自定义组件上不可靠）
  }
}

/* ------------------------------------------------------------------ */
/*  弹框 32：称呼输入 + 快捷胶囊                                          */
/* ------------------------------------------------------------------ */

.name-field {
  align-self: stretch;
  margin-top: rpx(14);

  &__input {
    box-sizing: border-box;
    width: 100%;
    height: rpx(48);
    padding: 0 rpx(14);
    font-size: rpx(14);
    color: $color-text-primary;
    background-color: $color-card;
    border: 1px solid $color-border;
    border-radius: rpx(12);
  }

  // 行内错误槽固定 20px：有无错误都不跳高
  &__slot {
    height: rpx(20);
    margin-top: rpx(4);
  }

  &__error {
    font-size: rpx(12);
    color: $color-danger;
  }
}

.quick-names {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: rpx(8);
  width: 100%;
  margin-top: rpx(10);
}

.quick-capsule {
  height: rpx(34);
  padding: 0 rpx(16);
  background-color: $color-input-disabled;
  // 常态占位透明描边：选中态加 1px 描边时不产生 2px 尺寸抖动（同 home/index.vue）
  box-sizing: border-box;
  border: 1px solid transparent;

  &--active {
    background-color: $color-primary-soft;
    border: 1px solid $color-primary;
  }

  &__text {
    font-size: rpx(13);
    font-weight: 500;
    color: $color-text-primary;
  }

  &--active &__text {
    color: $color-primary-deep;
    font-weight: 600;
  }
}
</style>
