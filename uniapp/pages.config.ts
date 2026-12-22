import { defineUniPages } from '@uni-helper/vite-plugin-uni-pages';
import { NAVIGATION_STYLE } from './src/config/navigation';

export default defineUniPages({
  pages: [],
  globalStyle: {
    backgroundColor: '@bgColor',
    backgroundColorBottom: '@bgColorBottom',
    backgroundColorTop: '@bgColorTop',
    backgroundTextStyle: '@bgTxtStyle',
    navigationBarBackgroundColor: '#F4EDE1', // 与 theme.json light.bgColor 一致（navigationStyle 为 custom，实际不渲染）
    navigationBarTextStyle: '@navTxtStyle',
    navigationBarTitleText: '婴儿监护器',
    navigationStyle: NAVIGATION_STYLE,
  },
  subPackages: [],
});
