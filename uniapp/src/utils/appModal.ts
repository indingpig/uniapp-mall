/**
 * AppModal 全局弹框服务：确认/提示/输入类场景替代 uni.showModal
 *
 * 用法：在触发弹框的页面模板挂一次 <AppModal />（src/components 自动注册），
 * 逻辑侧 Promise 化调用：
 *   const ok = await showAppModal({ title: '退出登录', content: '...', danger: true });
 *   if (!ok)
 *     return;
 * 输入弹框（替代原生 editable）用输入变体：
 *   const res = await showAppModalInput({ title: '邀请家人', placeholderText: '...' });
 *   if (!res.ok)
 *     return;
 *   const name = res.content.trim();
 *
 * 状态为模块级单例（服务与组件共享同一份 reactive state），Promise 在用户
 * 点按钮 / 点遮罩时收口；无 fail 路径（原生 fail 分支的场景不存在了）。
 * 同一时刻只有一个弹框：重复调用按「接管」处理——旧 Promise 立即
 * resolve({ ok: false })，新弹框顶替，对齐原生单弹框行为并防旧 Promise 悬挂。
 *
 * ActionSheet 形态（替代 uni.showActionSheet）见 appSheet.ts / AppSheet.vue。
 */

import { reactive } from 'vue';

export interface AppModalOptions {
  /** 标题 */
  title: string;
  /** 正文，缺省则只显示标题；editable 模式下作为输入框初始值 */
  content?: string;
  /** 确认按钮文案，默认「确定」 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string;
  /** 是否显示取消按钮，默认 true；false = 纯提示单按钮 */
  showCancel?: boolean;
  /** 危险操作：确认按钮用 danger-outline 红字形态（等价原 confirmColor: colors.danger） */
  danger?: boolean;
  /** 是否带输入框（一般走 showAppModalInput()，不要手填） */
  editable?: boolean;
  /** editable 模式的输入框占位文案 */
  placeholderText?: string;
}

/** 弹框收口结果：ok=确认与否；content=输入框内容（非 editable 恒 ''） */
export interface AppModalResult {
  ok: boolean;
  content: string;
}

interface AppModalState {
  visible: boolean;
  title: string;
  content: string;
  confirmText: string;
  cancelText: string;
  showCancel: boolean;
  danger: boolean;
  editable: boolean;
  placeholderText: string;
}

/** AppModal.vue 渲染源；外部请走 showAppModal()/showAppModalInput()，不要直接改 */
export const appModalState = reactive<AppModalState>({
  visible: false,
  title: '',
  content: '',
  confirmText: '确定',
  cancelText: '取消',
  showCancel: true,
  danger: false,
  editable: false,
  placeholderText: '',
});

let resolver: ((result: AppModalResult) => void) | null = null;

/**
 * 组件交互收口：确认 → ok=true（content=输入框内容），取消/遮罩 → ok=false。
 * 无待收口弹框时静默忽略。
 */
export function resolveAppModal(ok: boolean, content = '') {
  if (!resolver)
    return;
  const settle = resolver;
  resolver = null;
  appModalState.visible = false;
  settle({ ok, content });
}

/** 内部：打开弹框并挂收口 Promise（含接管语义） */
function openAppModal(options: AppModalOptions): Promise<AppModalResult> {
  // 接管语义：上一个弹框按取消收口，防旧 Promise 永久悬挂
  if (resolver)
    resolveAppModal(false);

  appModalState.title = options.title;
  appModalState.content = options.content ?? '';
  appModalState.confirmText = options.confirmText ?? '确定';
  appModalState.cancelText = options.cancelText ?? '取消';
  appModalState.showCancel = options.showCancel ?? true;
  appModalState.danger = options.danger ?? false;
  appModalState.editable = options.editable ?? false;
  appModalState.placeholderText = options.placeholderText ?? '';
  appModalState.visible = true;

  return new Promise((resolve) => {
    resolver = resolve;
  });
}

/**
 * 弹确认/提示框。resolve(true)=确认，resolve(false)=取消（含点遮罩、被新弹框接管）。
 * 前提：当前页面已挂 <AppModal />。
 */
export async function showAppModal(options: AppModalOptions): Promise<boolean> {
  const result = await openAppModal(options);
  return result.ok;
}

/**
 * 输入弹框（替代原生 uni.showModal 的 editable）。确认 → { ok: true, content }，
 * 取消/遮罩 → { ok: false, content: '' }。content 需调用方自行 trim。
 * 前提：当前页面已挂 <AppModal />。
 */
export function showAppModalInput(options: AppModalOptions): Promise<AppModalResult> {
  return openAppModal({ ...options, editable: true });
}
