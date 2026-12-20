/**
 * uni-app x 页面生命周期组合式 API 的最小全局声明（仅纯 TS 类型检查用）。
 *
 * HBuilderX 的 uvue 编译器会全局注入 onBackPress 等生命周期函数，无需显式 import；
 * 但 tsc --noEmit 只识别 types/ 下的声明，故此处补齐 hooks 中实际用到的函数，
 * 运行时不会产生任何代码。
 */
declare function onBackPress(
  callback: (options: { from?: string }) => boolean | null | void,
): void;
