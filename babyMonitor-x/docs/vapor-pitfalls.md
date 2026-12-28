# uni-app x 蒸汽模式（Vapor Mode）真机踩坑与排障复盘手册

> 记录 `babyMonitor-x` 迁移期间（HBuilderX 5.39 + 蒸汽字节码模式 + Android 真机）真实遇到并亲手定位修复的典型 Bug。每条均按 **现象 → 底层原因 → 多种解决方案对比 → 我们最终采用与防复发措施** 编写，方便查阅与复习。

---

## 目录

1. [Bug 1：已登录冷启动 `SIGABRT` 闪退（`:style` 求值为 `undefined`）](#bug-1已登录冷启动-sigabrt-闪退style-求值为-undefined)
2. [Bug 2：切 Tab 回到已访问页变空白（离场 `animation ... forwards` 锁死原生透明度）](#bug-2切-tab-回到已访问页变空白离场-animation--forwards-锁死原生透明度)
3. [Bug 3：切 Tab 页面抖动/颤抖（`display: none → flex` 叠加位移动画与清类重排）](#bug-3切-tab-页面抖动颤抖display-none--flex-叠加位移动画与清类重排)
4. [Bug 4：历史时间线「开始安睡」误显离线图标（线协议状态名漏经映射）](#bug-4历史时间线开始安睡误显离线图标线协议状态名漏经映射)
5. [Bug 5：CSS `lines: N` 真机截断失效并触发编译告警](#bug-5css-lines-n-真机截断失效并触发编译告警)
6. [Bug 6：输入弹框软键盘顶飞固定顶栏 & 关框后键盘不收起](#bug-6输入弹框软键盘顶飞固定顶栏--关框后键盘不收起)
7. [Bug 7：根 `uni.scss` 注入报错 & 自定义基座模块按需裁剪报错](#bug-7根-uniscss-注入报错--自定义基座模块按需裁剪报错)
8. [Bug 8：`bin-bluetooth` 持续回调触发一次即失效（`interface.uts` 缺 `@UTSJS.keepAlive`）](#bug-8bin-bluetooth-持续回调触发一次即失效interfaceuts-缺-utsjskeepalive)
9. [Bug 9：Vapor `CDOMThread` 空指针 `SIGSEGV`（多根 `<template v-for/v-if>` 切换竞态）](#bug-9vapor-cdomthread-空指针-sigsegv多根-template-v-forv-if-切换竞态)
10. [Bug 10：退栈回首页时 `CustomTabBar` 后台过渡丢失导致底栏空白](#bug-10退栈回首页时-customtabbar-后台过渡丢失导致底栏空白)
11. [Bug 11：`uts-wavrec` 44B WAV 头静默损坏 & 未编入 `uni-file-system` 时相册保存降级](#bug-11uts-wavrec-44b-wav-头静默损坏--未编入-uni-file-system-时相册保存降级)
12. [附录：真机排障如何看监控日志（三板斧）](#附录真机排障如何看监控日志三板斧)

---

## Bug 1：已登录冷启动 `SIGABRT` 闪退（`:style` 求值为 `undefined`）

### 1. 现象
- 未登录状态下启动 App 一切正常；
- 登录成功、退出 App 后再次冷启动打开，**瞬间闪退**（甚至来不及看到页面）。

### 2. 为什么会这样（完整崩溃链路）
1. 四个主 Tab 顶栏都写了如下绑定（用于在微信小程序下避让右上角胶囊）：
   ```html
   <view class="header" :style="capsuleTopGap ? { paddingTop: `${capsuleTopGap}px` } : undefined">
   ```
2. **为什么未登录时不崩？** 未登录时 `HomeTab` 渲染的是 `v-if="isGuest"` 的游客顶栏，那个节点**没有**绑定上述 `:style`；而登录后退出重开，冷启动首帧就直接走 `v-else` 的登录态顶栏。
3. Android 端 `capsuleTopGap` 为 `0`，三元表达式求值为 `undefined`。
4. 在传统 Web / Vue 3 H5 中，`:style="undefined"` 会被安全忽略；但在 **uni-app x 5.39 蒸汽字节码运行时**，底层 `normalizeSharedDataStyle(style)` **没有判空**，直接执行 `Object.keys(style)`，抛出：
   ```text
   TypeError: Cannot convert undefined or null to object
     at Object.keys (<anonymous>)
     at normalizeSharedDataStyle (<embedded>)
     at Object.setSharedDataStyle (<embedded>)
   ```
5. 该异常发生在 `HomeTab` 的渲染副作用（`RenderEffect.render`）中，导致 `HomeTab` 渲染函数半路中断、未能返回完整的 `sharedData` 给父容器 `MainShell`；
6. 随后原生层 C++ 渲染线程 `CDOMThread` 拿到不完整的组件 `sharedData` 槽位，直接抛出未捕获的 `std::runtime_error`（`TemplateRenderElementHelperHostAdapter received an unsupported component sharedData source.` 或 `Dynamic render adapter if condition block must return bool.`），触发 `libc` `SIGABRT` 进程崩溃。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：空回退改用 `{}` + 静态守卫（已采用）** | 把 `:style="cond ? {...} : undefined"` 改为 `:style="cond ? {...} : {}"`，对象内属性也兜底（如 `color ?? colors.cardSoft`），并在 `check-ucss.mjs` 新增 `no-nullable-style` 规则 | 改动最小、语义清晰，编译期即可拦截所有复发 | 需团队/CI 守卫记住别在计算属性内部偷偷返回 `undefined` |
| **方案 B：Hook / Computed 直接输出非空样式对象** | 在 `useCapsuleGap()` 里直接返回 `capsuleHeaderStyle = computed<Record<string, string>>(() => ... ? { paddingTop: ... } : {})`，模板只写 `:style="capsuleHeaderStyle"` | 模板更干净，调用方不可能手抖写出 `: undefined`，TS 类型强约束返回值恒为 `Record<string, string>` | 仅覆盖封装进 Hook 的样式，零散行内 `:style` 仍需规范兜底 |
| **方案 C：用条件 `:class` 替代动态 `:style`** | 仅当样式值是有限枚举（如不同状态色/边距档位）时，改为 `:class="{ 'header--shifted': hasGap }"` | 完全绕开 `setSharedDataStyle`，性能更好 | 不适合 `paddingTop: `${gap}px`` 这类运行时动态像素值 |
| **方案 D：平台条件编译隔离** | 仅在 `#ifdef MP-WEIXIN` 下绑动态 `:style`，App 端直接写静态节点 | App 端零额外绑定开销 | 模板需要维护两份条件编译分支，略显啰嗦 |

### 4. 最终落地与防复发
- 修复全部 4 个主 Tab 顶栏 `:style` 回退为 `{}`，并补齐 `StatsTab` 图例圆点颜色兜底（Commit `3fa658c`）；
- 在 `scripts/check-ucss.mjs` 新增 `no-nullable-style` 规则与单测，后续任何模板写出 `:style="...undefined|null..."` 会在本地自检直接报错拦截。

---

## Bug 2：切 Tab 回到已访问页变空白（离场 `animation ... forwards` 锁死原生透明度）

### 1. 现象
- 登录后首次依次点「首页 → 历史 → 统计 → 设置」，每个 Tab 都渲染正常；
- **只要再切回之前离开过的任意 Tab**（例如从「历史」切回「首页」），内容区整片空白，只剩米色背景和底部的 `CustomTabBar`；
- HBuilderX 控制台与 `adb logcat -b crash` **均无任何报错或崩溃**。

### 2. 为什么会这样
1. 主壳 `pages/home/index.uvue` 原先为切 Tab 写了双向离场动画：
   ```scss
   .tab-panel--leave-forward {
     animation: tab-leave-forward 160ms cubic-bezier(0.4, 0, 1, 1) forwards;
   }
   @keyframes tab-leave-forward {
     from { opacity: 1; transform: translate3d(0, 0, 0); }
     to   { opacity: 0; transform: translate3d(-9px, 0, 0); }
   }
   ```
2. `forwards`（`animation-fill-mode: forwards`）会指示 Android 原生动画器在动画结束后**把底层 `View.setAlpha(0f)` 锁死在 `0`**；
3. 170ms 后定时器清空 `leavingTab`，移除 `.tab-panel--leave-forward` 类并把该面板切成 `display: none`（`View.GONE`）；
4. 当你再次切回这个面板时，`.tab-panel--active` 只切了 `display: flex`，没有还原之前被 `forwards` 改写的原生 `View.alpha`——在浏览器 DOM 里去掉 `animation` 属性会自动回退到默认 `opacity: 1`，但在 **uni-app x Android 原生 View 属性动画引擎**下，已落到原生 View 上的 `alpha = 0f` 没有自动复原，于是整个面板虽然在屏幕里且布局完整，但处于**完全透明不可见**状态；
5. 首次访问的 Tab 因为从未经历过离场动画（原生 `alpha` 仍是初始 `1f`），所以首次看总是正常的。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：移除离场 `forwards` 动画，仅做干净切换（已采用）** | 删掉 `leavingTab` 和 `tab-leave-* forwards`，只切换面板显隐 | 彻底根除原生 `alpha = 0` 残留，无定时器竞态，快速连点 100% 稳定 | 离场 Tab 无渐隐过程（实际与主流原生 App 体验一致） |
| **方案 B：在静止态显式声明 `opacity: 1` + 弃用 `forwards`** | `.tab-panel--active { opacity: 1; }`，且离场改用 `transition: opacity 150ms` 而非 `animation ... forwards` | `transition` 驱动的是可逆的目标属性值，切回 `opacity: 1` 时有明确的反向补间 | `display: none` 会立即打断 `transition`，需配合 `pointer-events: none` + `visibility` 延迟隐藏，复杂度高 |
| **方案 C：用 `z-index` + `opacity` 叠层替代 `display: none`** | 所有已访问 Tab 始终 `display: flex`，切 Tab 只切 `opacity: 1/0` 与 `z-index` + `pointer-events` | 无 `display: none ↔ flex` 切换与重排 | 不可见 Tab 仍参与原生视图树合成与内存占用；且必须严格防止底层滚动容器截获触摸事件 |
| **方案 D：改用原生 `<swiper>` 承载 4 个 Tab** | 外壳改为 `<swiper :current="activeIdx" :duration="200">` 包裹 4 个 `<swiper-item>` | 原生 C++/Kotlin 视图层直接驱动左右滑动过渡，自带跟手与防闪烁 | 会开放左右横滑手势（可能与统计页横向交互/图表冲突），且各 Tab 懒挂载需要额外处理 |

### 4. 最终落地
- 先移除了离场 `forwards` 动画并验证往返切回全部正常（Commit `3ab5b6e`），随后结合 Bug 3 进一步收敛为纯 `display: flex / none`（见下节）。

---

## Bug 3：切 Tab 页面抖动/颤抖（`display: none → flex` 叠加位移动画与清类重排）

### 1. 现象
- 修复 Bug 2 空白页后，虽然切回已访问 Tab 都能正常显示了，但在真机上切换 Tab 时，页面内容会出现肉眼可见的**短暂抖动 / 颤抖**。

### 2. 为什么会这样
移除离场动画后，主壳当时还保留了入场动画 `@keyframes tab-enter-forward/backward`（`opacity: 0, translate3d(±14px, 0, 0) → 1, 0`，220ms）并在 250ms 后通过 `setTimeout` 移除动画类。在蒸汽字节码模式 Android 原生渲染管线下，这会制造**两段抖动**：
1. **首帧闪跳（Frame 0 → Frame 1）**：`display: none → flex` 触发布局时，原生 View 先在 `x = 0, opacity = 1` 显形一帧，紧接着下一帧 `@keyframes` 才生效把整页瞬间拉到 `±14px`、`opacity = 0` 再滑回 `0`，形成「先闪一下再横移」的颤抖感；
2. **尾帧微颤（`t = 250ms`）**：`enterTimer` 到点把 `enteringTab` 置 `null` 移除动画类，触发 `CDOMThread` 再次执行样式 diff 与图层重挂（hardware layer attach/detach），在动画刚停稳的瞬间又轻抖一下；
3. 同时整屏 `<scroll-view>` / `<list-view>` 做 14px 横移，与底部 `CustomTabBar` 正在运行的水滴滑块动画叠加在一起，视觉上显得不稳。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：纯 `display: flex / none` 瞬切 + 底栏承载动效（已采用）** | 去掉整页内容区位移动画与定时器，切换立即显示目标 Tab，把丝滑动效聚焦在底部 `CustomTabBar` 水滴滑块和图标弹性缩放上 | **0 帧抖动、0 定时器竞态、0 `transform` 破坏 `position: fixed` 弹层**，完全对齐微信 / iOS / Android 原生底部导航习惯，代码精简 80+ 行 | 内容区本身无滑动过渡 |
| **方案 B：仅做轻量透明度渐变（无位移、无定时器删类）** | 仅对常驻面板切换 `opacity` 过渡（例如 120ms），不做 `translate3d`，也不在结束后移除类 | 没有水平像素抖动，也不触发尾帧拆类重排 | 需搭配常驻叠层（不能同时切 `display: none`），会增加不可见 Tab 的视图层内存开销 |
| **方案 C：原生 `<swiper>` 平滑切换** | 使用 `<swiper :current="idx" :disable-touch="true" :duration="180">` | 动画完全在原生 UI 线程跑，不会出现 JS→C++ 跨线程首帧闪跳 | 嵌套 `<list-view>` / `<scroll-view>` 时需额外实测手势冲突与各 Tab 独立滚动恢复 |
| **方案 D：改用 uni-app x 原生 `tabBar` 多页模式** | 在 `pages.json` 配原生 `tabBar`，4 个 Tab 拆成 4 个独立页面 | 系统级切页，完全免维护单页壳 | 无法实现当前的自定义悬浮圆角水滴胶囊 `CustomTabBar`，且首页 WebSocket 需要抽离到 App 全局层 |

### 4. 最终落地
- 采用方案 A（Commit `93f7fd8`），主壳切 Tab 改为纯 `display: flex / none`，彻底消除首尾两段抖动，且静止态无任何 `transform` 影响内部 `position: fixed` 弹层。

---

## Bug 4：历史时间线「开始安睡」误显离线图标（线协议状态名漏经映射）

### 1. 现象
- 真机截图巡检「历史」Tab 时发现，时间线里 `12:13 开始安睡 · 音量回落至底噪区` 这一行显示的图标不是绿色月亮，而是灰色断网 `wifi-off` 图标。

### 2. 为什么会这样
- 后端接口返回的线协议状态字符串（Wire Status）是 `'sleeping' | 'awake' | 'playing' | 'crying' | 'offline'`；
- 前端视觉字典 `EVENT_META` 的键是设计终版枚举 `CardState`（`'sleep' | 'awake' | 'active' | 'noise' | 'cry' | 'offline'`）；
- `HistoryTab.uvue` 迁移时直接写了 `EVENT_META[e.to as keyof typeof EVENT_META] ?? EVENT_META.offline`：用 `as` 绕过了 TS 类型检查，运行时 `'sleeping'` 查不到键，于是静默回落成了 `EVENT_META.offline`（`wifi-off`）。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：显式走 `toCardState(e.to)` 映射（已采用）** | 统一通过 `constants/babyStatus.ts` 导出的 `toCardState()` 把线协议状态转为 `CardState` 再查 `EVENT_META` | 与 `HomeTab` 口径完全统一，零冗余字典 | 每次新增消费点需记得调用 `toCardState` |
| **方案 B：在 `api/` 层或 `segmentsToEvents` 统一转换** | `StatusEvent` 直接多给一个已映射好的 `cardState: CardState` 字段 | 所有页面直接读 `e.cardState`，彻底杜绝再漏转 | 略微扩大数据对象字段数 |
| **方案 C：严禁 `as keyof typeof` 强转，让 TS 编译期报错** | `EVENT_META` 仅接受 `CardState`，禁止强转 `string` | 写错直接被 `tsc --noEmit` 拦下 | 需要配合编码规范/ESLint 约束 |

---

## Bug 5：CSS `lines: N` 真机截断失效并触发编译告警

### 1. 现象
- HBuilderX 5.39 编译时输出告警提示 CSS `lines` 属性已废弃；
- 真机实测 4 行长文本在 `.line-clamp-2` 下**没有被截断成 2 行省略号**，而是全部撑开显示。

### 2. 为什么会这样
- 早期 NVUE / uni-app x 曾用 CSS `lines: 2` 控制多行省略；但 **HBuilderX 5.39 蒸汽模式已正式废弃 CSS `lines`**，编译器直接丢弃该声明，改由 `<text>` 组件属性 `:max-lines="N"` 原生控制。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：`<text :max-lines="N">` + 静态守卫（已采用）** | 多行省略用 `<text :max-lines="N" class="text-ellipsis">`，单行用 `<text :max-lines="1" class="truncate">`（`white-space: nowrap; overflow: hidden; text-overflow: ellipsis;`），并加 `check:ucss` 规则 `no-css-lines` | 官方推荐、零编译警告、真机单/双行截断均精准生效 | 必须把文本直接写在 `<text>` 上（UCSS 本身也强制文本在 `<text>` 内） |
| **方案 B：JS 层按字符数截断拼 `…`** | 通过工具函数按长度切片 | 不依赖排版引擎 | 中英文/数字宽窄不一，无法按容器实际像素宽度对齐，视觉粗糙 |

---

## Bug 6：输入弹框软键盘顶飞固定顶栏 & 关框后键盘不收起

### 1. 现象
- 在带顶部固定导航栏的页面打开输入弹框（`AppModal` editable 模式）并聚焦 `<input>` 时，Android 软键盘弹出把自定义固定顶栏直接顶进系统状态栏；
- 点「取消」或「确定」关闭弹框后，弹框消失了但软键盘仍停留在屏幕上（`mInputShown=true`）。

### 2. 为什么会这样
- uni-app x 已不支持旧版 `app-plus.softinputMode` 配置；Android 默认 `<input>` 的 `adjust-position` 为 `true`，键盘弹起时会整体上推窗口；
- 关闭自定义 `<view v-if="visible">` 弹框时，只是卸载了弹框 DOM，未主动通知 Android `InputMethodManager` 隐藏软键盘。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：`:adjust-position="false"` + 关框调 `uni.hideKeyboard()`（已采用）** | 居中弹框内 `<input>` 固定设 `:adjust-position="false"`；弹框关闭与页面 `onHide` 统一调用 `uni.hideKeyboard()`（包裹 `try/catch`） | 顶栏纹丝不动、关框即收键盘、实现极简 | 居中弹框若在极小屏上偏低，需确保弹框位于屏幕中上部以免被键盘遮挡 |
| **方案 B：监听键盘高度动态上抬弹框** | 监听 `uni.onKeyboardHeightChange`，给弹框容器动态加 `marginBottom` | 即使小屏或底部输入框也绝不被键盘遮挡 | 需注意跨端兼容与页面销毁时解绑监听 |
| **方案 C：长表单页保持 `adjust-position="true"` + `<scroll-view>`** | 非弹框的长表单页（如注册页 5 字段）允许系统上推或滚动定位当前聚焦字段 | 底部输入框（如「确认密码」）不会被键盘盖住 | 顶部返回栏若是 `position: fixed` 需实测是否被顶出可视区 |

---

## Bug 7：根 `uni.scss` 注入报错 & 自定义基座模块按需裁剪报错

### 1. 现象
- **现象 A**：子目录页面编译报错 `Can't find stylesheet to import: @forward './styles/uni.scss'`；
- **现象 B**：在 `HomeTab` 里新增 `uni.getClipboardData` 后，真机热推运行时报错 `uni-clipboard 模块不存在，请重新打自定义基座`。

### 2. 为什么会这样
- **A**：HBuilderX 5.39 会把根目录 `uni.scss` **原样文本拼接**到每个 `.uvue` 的 `<style lang="scss">` 顶部。写相对路径 `./styles/...` 在 `pages/xxx/index.uvue` 里会解析成 `pages/xxx/styles/...` 找不到；写 `@forward` 只能对外转发，不会把变量/mixin 暴露到当前文件作用域。
- **B**：uni-app x 自定义调试基座在云端打包时会做 **内置模块 Tree-Shaking**——只打包构建那一刻源码里实际引用到的 `uni-*` 模块（如 `uni-storage`、`uni-network`）。后续热推 JS 如果调用了打包基座时没用到的内置 API（如 `uni-clipboard`、`uni-keyboard`、`uni-saveImageToPhotosAlbum`），原生桥会直接抛「模块不存在」。

### 3. 多种解决方案对比

| 方案 | 做法 | 优点 | 缺点 / 注意点 |
| --- | --- | --- | --- |
| **方案 A：根 `uni.scss` 改 `@use '@/styles/...' as *;` + 非核心 API `try/catch` 降级 + 阶段末统一重打一次基座（已采用）** | 路径改别名 `@/` + `@use ... as *`；剪贴板/相册/键盘收起均 `try/catch` 降级，等全部页面迁完再重打一次基座 | 开发期不必每加一个 API 就排队 20 分钟重打基座，同时零运行时崩溃 | 重打基座前，剪贴板自动识别等增强功能处于静默降级态 |
| **方案 B：在探针页预先锚定全部内置 API 后再打基座** | 在首次打自定义基座前，把全项目将用到的所有 `uni.*` 模块提前在探针页引用一遍 | 整个迁移周期只需打一次自定义调试基座 | 需要提前盘全所有内置 API（漏一个仍需重打或降级） |
| **方案 C：封装统一原生能力安全层 `utils/nativeSafe.ts`** | 把 `getClipboardData` / `setClipboardData` / `hideKeyboard` / `saveImageToPhotosAlbum` 收口成带降级和日志的统一工具函数 | 业务页面零重复 `try/catch` 样板代码 | 需在工具层维护封装 |

---

## Bug 8：`bin-bluetooth` 持续回调触发一次即失效（`interface.uts` 缺 `@UTSJS.keepAlive`）

### 1. 现象
- Android 真机连接 ESP32 后调用 `discoverServices()` 始终只回调第 1 个系统特征值（`count = 1`），后续全部自定义配网特征值被丢弃，页面报错「未找到配对服务」；同理 `startScan`、`observe` 在回调第 1 次后即静默停止。

### 2. 为什么会这样
- HBuilderX 5.39 蒸汽模式 V2 桥接生成器（`genProxyCodeV2`）生成 JS 代理代码时，**只读取 `interface.uts` 接口方法上的 JSDoc `/** @UTSJS.keepAlive */`**，不会从 `app-android/index.uts` 的实现类继承该注解；
- 结果生成的 `registerUTSInterface` 将三者全部标成 `keepAlive: false`，原生侧第一次回调完毕便销毁 JS 回调句柄。

### 3. 最终落地与注意
- 在 `uni_modules/bin-bluetooth/utssdk/interface.uts` 为 `IScanner.startScan`、`IPeripheral.discoverServices`、`IPeripheral.observe` 补齐 `/** @UTSJS.keepAlive */`（Commit `f25e934`；仅影响 JS 代理层，免重打基座）；
- `bin-bluetooth` 为插件市场插件（v1.5.0），后续升级插件版本时切勿覆盖这 3 处 JSDoc 标注。

---

## Bug 9：Vapor `CDOMThread` 空指针 `SIGSEGV`（多根 `<template v-for/v-if>` 切换竞态）

### 1. 现象
- 在 `pairing`（BLE 连接成功切入 `wifi` 步骤）、`family-share`（动态增删待确认邀请行）等状态切换瞬间，App 原生层直接闪退，`adb logcat -b crash` 报：
  `signal 11 (SIGSEGV)`，`CDOMThread`，栈帧落在 `TemplateRenderElementSharedDataFieldTracker::Track`。

### 2. 为什么会这样
- 在同一渲染 flush tick 中，多根 `<template v-for>` 内嵌套 `v-if/v-else` 状态翻转，或 `v-for` 内联比较（如 `connectingId === dev.deviceId`）触发的 `createSharedDataSelector` 与父级 `v-if` 卸载发生竞态，导致 C++ 片段渲染跟踪器访问已释放节点空指针；多根 `<template v-else-if>` 在 `firmware` 升级状态流转中也存在同类风险。

### 3. 最终落地与编码铁律
1. 静态短列表（如 `pairing`/`firmware` 的 3 步进度条）直接展开为 3 个具体 `<view>`，不用多根 `<template v-for>`；
2. 动态列表一律使用单根 `<view v-for>`（如 `family-share` 成员与待确认邀请列表，Commit `6097bb0`），并用 `computed` 预先计算布尔字段，避免模板内联比较触发 `createSharedDataSelector`；
3. 会频繁发生状态翻转的多根节点（如 `firmware` 运行态区块与底部操作区）统一用具体 `<view>` 容器包裹替代 `<template v-else-if>`（Commit `5ca463f` 与后续底部操作区收口）。

---

## Bug 10：退栈回首页时 `CustomTabBar` 后台过渡丢失导致底栏空白

### 1. 现象
- 从「设置」Tab 进入二级页（如配网页 `pairing`），完成后通过 `navigateToMainTab('home')` 退栈并切回「首页」Tab；返回首页后，底部 `CustomTabBar` 第 4 个「设置」图标与文字整格消失（空白），直到再次点一下才恢复。

### 2. 为什么会这样
- `navigateToMainTab('home')` 先同步修改 `activeMainTab`，再执行 `uni.navigateBack()`；此时主壳 `pages/home/index` 仍处于 `onHide` 后台态；
- `CustomTabBar` 离场项文字与图标带 40ms 延迟 CSS `transition`（`opacity` / `color`），在 Android Vapor 后台不可见页面里触发过渡时会被原生动画器丢弃或卡死在中间态，退栈恢复前台后停留在 `opacity: 0` / 白字白底。

### 3. 最终落地与防复发
- 在 `utils/mainTab.ts` 引入延迟队列：二级页调用 `navigateToMainTab` 退栈时先记入 `pendingMainTab`，待 `pages/home/index` 触发 `onShow`（`onMainShellShow()`）后再切 Tab；
- `CustomTabBar` 新增 `pageVisible` prop，页面不可见时通过 `.tabbar--no-anim` 将所有过渡置为 `0ms`（Commit `32fc008` + 单测守卫）。

---

## Bug 11：`uts-wavrec` 44B WAV 头静默损坏 & 未编入 `uni-file-system` 时相册保存降级

### 1. 现象
- **现象 A（采集 WAV 损坏）**：采集页原生直录显示保存成功、文件大小 `921,644 B`（与 `44 + samples * 2` 完全一致），但实读手机上生成 WAV 文件的前 44 字节发现：`fmt ` 块写成了 `fml `（`0x6C` 而非 `0x74`），且 `RIFF ChunkSize` 停在 `36`、`data` 长度停在 `0`，导致标准播放器与 Edge Impulse 均无法解析；
- **现象 B（相册保存失败）**：家庭共享页点击「保存二维码到相册」弹 toast 提示不支持，即使基座已编入 `uni-media`。

### 2. 为什么会这样
- **A**：`uts-wavrec/utssdk/app-android/index.uts` 的 `wavHeaderBytes()` 误把 `'t'` (`0x74`) 写成 `'l'` (`0x6C`)；`openRecording()` 写了 `dataLen = 0` 占位头后，`finishWith()` 冲完尾窗直接 `raf?.close()` 漏掉了 `seek(0)` 回补头长度，且未对同名旧文件做 `setLength(0)` 截断。以往验收只看总字节数，未校验 RIFF 头；
- **B**：`family-share` 原先用 `uni.getFileSystemManager()` 写临时 PNG 再传给 `uni.saveImageToPhotosAlbum`，但自定义基座未摇树编入 `uni-file-system`，调 `getFileSystemManager` 直接抛错进入兜底分支。

### 3. 最终落地
- 修复 `uts-wavrec` 全部 3 处问题，重打 `v1.0.2` 自定义调试基座后真机实测 `background_002.wav`（`598,060 B`），核验前 44 字节 `RIFF` / `598,052` / `WAVE` / `fmt ` / `data` / `598,016` 逐字节精准吻合；
- `family-share` 在 `#ifdef APP` 下优先走 `uts-wavrec.saveWavBase64()` 直写应用私有目录后调用 `uni.saveImageToPhotosAlbum`，实测写入 Android MediaStore（Commit `6097bb0`）。

---

## 附录：真机排障如何看监控日志（三板斧）

在蒸汽模式下排查真机问题，推荐按以下顺序组合定位，通常 1 分钟内就能锁死根因：

1. **看 JS / 路由 / WS 实时流（HBuilderX CLI）**
   - 运行 `cli launch app-android`（不要接管道）后，终端会实时输出 `App Launch`、`进入页面`、所有 `console.log/warn/error` 和 Vue 警告；
   - **适合排查**：接口异常、WS 断连、JS 运行时异常、页面生命周期顺序。
2. **看原生崩溃与桥接错误（`adb logcat`）**
   - 发生闪退时第一时间抓崩溃缓冲区（即使刚闪退完再插线也保留着）：
     ```bash
     adb logcat -d -b crash -t 120
     ```
   - 查 JS 异常与原生桥（UTS / `CDOMThread` / `GenBridgeFacade`）：
     ```bash
     adb logcat -d | grep -E "JSConsole|CDOMThread|GenBridgeFacade|AndroidRuntime" | tail -n 80
     ```
   - **适合排查**：`SIGABRT` / `SIGSEGV` 原生闪退、`normalizeSharedDataStyle` 类字节码异常、UTS 模块缺失或权限异常。
3. **无报错却界面异常（空白 / 错位 / 截断）时用截屏 + 布局树对拍**
   - 像 Bug 2（`forwards` 锁死 `alpha=0`）、Bug 4（图标映射错）、Bug 5（`lines` 失效）都属于**零报错静默异常**；
   - 直接用 `adb exec-out screencap -p > screen.png` 抓真机实时画面，配合 `adb shell input tap x y` 做往返切换、快速连点与强杀冷启复现，能一眼看穿渲染层问题。
