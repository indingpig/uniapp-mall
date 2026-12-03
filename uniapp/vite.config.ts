import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import Uni from '@uni-helper/plugin-uni';
import Components from '@uni-helper/vite-plugin-uni-components';
import { UniUIResolver } from '@uni-helper/vite-plugin-uni-components/resolvers';
import UniLayouts from '@uni-helper/vite-plugin-uni-layouts';
import UniManifest from '@uni-helper/vite-plugin-uni-manifest';
import UniPages from '@uni-helper/vite-plugin-uni-pages';
import { defineConfig } from 'vite';

export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: `@use "@/styles/uni.scss" as *;\n@use "@/styles/page-layout.scss" as *;\n@use "@/styles/state.scss" as *;\n@use "@/styles/list-item.scss" as *;\n@use "@/styles/section.scss" as *;\n@use "@/styles/patterns.scss" as *;\n`,
      },
    },
  },
  server: {
    // 绑全部接口：与其他 vite 项目同端口时能正确检测冲突（自动 +1 生效），
    // 手机/局域网设备也可通过 http://<本机IP>:5173 访问
    host: true,
    proxy: {
      '/api': {
        // 默认 localhost:3001；可用 VITE_PROXY_TARGET 覆盖（Windows 机 3001 被 WSL 转发占用时起 3101）
        target: process.env.VITE_PROXY_TARGET || 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
        // rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  plugins: [
    // https://uni-helper.js.org/vite-plugin-uni-components
    Components({
      dts: true,
      resolvers: [UniUIResolver()],
    }),
    // https://uni-helper.js.org/vite-plugin-uni-pages
    UniPages({
      // 固定启动页为首页（文件扫描顺序不稳定，不能依赖目录序）
      homePage: 'pages/home/index',
    }),
    // https://uni-helper.js.org/vite-plugin-uni-layouts
    UniLayouts(),
    // https://uni-helper.js.org/vite-plugin-uni-manifest
    UniManifest(),
    // https://uni-helper.js.org/plugin-uni
    Uni(),
  ],

});
