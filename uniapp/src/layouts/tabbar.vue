<!-- tab 页共用布局：页面内容 + 底部 TabBar。
     页面通过 <route> 块声明 { "layout": "tabbar" } 启用（pages.json 生成时透传，
     由 vite-plugin-uni-layouts 包装）。运行时仍每页各挂一个实例——uni.switchTab
     是整页替换，uni-app 没有跨页面持久的应用级外壳。 -->
<script setup lang="ts">
import { useFamilyRole } from '@/utils/family';

// 未登录/未加入（role === 'none'）时隐藏 TabBar：未登录首屏（设计板 24）是纯净
// 引导页，防止误点历史/统计空页（方案-登录注册与手机白名单 §5.2）
const familyRole = useFamilyRole();
</script>

<template>
  <slot />
  <CustomTabBar v-if="familyRole !== 'none'" />
</template>
