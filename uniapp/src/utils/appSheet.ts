/**
 * AppSheet 全局底部动作条服务：替代 uni.showActionSheet
 *
 * 用法：在触发弹层的页面模板挂一次 <AppSheet />（src/components 自动注册），
 * 逻辑侧 Promise 化调用：
 *   const tapIndex = await showAppSheet({ items: ['复制邀请内容', '保存到相册'] });
 *   if (tapIndex < 0)
 *     return; // 用户点遮罩取消（对应原 fail 回调）
 *   const label = items[tapIndex];
 *
 * 状态为模块级单例（服务与组件共享同一份 reactive state）；同一时刻只有
 * 一个弹层，重复调用按「接管」处理——旧 Promise 立即 resolve(-1)。
 * 与 appModal.ts 相互独立（弹框与弹层不会同时触发，无需互斥）。
 */

import { reactive } from 'vue';

export interface AppSheetOptions {
  /** 选项文案列表（建议 ≤6 项，超出会顶满屏幕） */
  items: string[];
}

interface AppSheetState {
  visible: boolean;
  items: string[];
}

/** AppSheet.vue 渲染源；外部请走 showAppSheet()，不要直接改 */
export const appSheetState = reactive<AppSheetState>({
  visible: false,
  items: [],
});

let resolver: ((index: number) => void) | null = null;

/** 组件交互收口：点选项 → 下标，点遮罩 → -1；无待收口弹层时静默忽略 */
export function resolveAppSheet(index: number) {
  if (!resolver)
    return;
  const settle = resolver;
  resolver = null;
  appSheetState.visible = false;
  settle(index);
}

/**
 * 弹底部动作条。resolve(下标)=选中项，resolve(-1)=取消（点遮罩、被新弹层接管）。
 * 前提：当前页面已挂 <AppSheet />。
 */
export function showAppSheet(options: AppSheetOptions): Promise<number> {
  // 接管语义：上一个弹层按取消收口，防旧 Promise 永久悬挂
  if (resolver)
    resolveAppSheet(-1);

  appSheetState.items = [...options.items];
  appSheetState.visible = true;

  return new Promise((resolve) => {
    resolver = resolve;
  });
}
