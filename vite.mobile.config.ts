import { defineConfig } from 'vite';

// 安卓九宫格页面的独立构建入口，产出 dist-mobile，与桌面端 dist 互不影响。
export default defineConfig({
  root: 'mobile',
  base: './',
  build: {
    outDir: '../dist-mobile',
    emptyOutDir: true,
    target: 'es2017',
    minify: 'esbuild',
    sourcemap: false,
  },
});
