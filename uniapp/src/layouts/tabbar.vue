<!-- tab 页共用布局：页面内容 + 底部 TabBar。
     页面通过 <route> 块声明 { "layout": "tabbar" } 启用（pages.json 生成时透传，
     由 vite-plugin-uni-layouts 包装）。运行时仍每页各挂一个实例——uni.switchTab
     是整页替换，uni-app 没有跨页面持久的应用级外壳。 -->
<script setup lang="ts">
import { useFamilyRole } from '@/utils/family';

// App/H5 端必须**无条件**隐藏原生 TabBar（pages.json 的 tabBar 列表会被 uni
// 渲染成原生条，自定义皮肤在 CustomTabBar 组件里）。不能挂在 CustomTabBar
// 的挂载上——未登录态（familyRole==='none'）不挂该组件时，若没人调
// hideTabBar，原生条会裸露出来顶掉整块布局（2026-11-29 真机实证）。
// 小程序端 custom:true 已自动隐藏，无需调用。
// #ifdef APP-PLUS || H5
uni.hideTabBar();
// #endif

// 自定义 TabBar 按登录态显隐：未登录首屏（设计板 24）为纯净引导页，
// 防止误点历史/统计空页（方案-登录注册与手机白名单 §5.2）
const familyRole = useFamilyRole();
</script>

<template>
  <slot />
  <CustomTabBar v-if="familyRole !== 'none'" />
</template>
