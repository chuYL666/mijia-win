import { defineConfig } from 'vite';

// 安卓九宫格页面的独立构建入口，产出 dist-mobile，与桌面端 dist 互不影响。
const appVersion = process.env.VITE_APP_VERSION || '1.3.26';

export default defineConfig({
  root: 'mobile',
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  build: {
    outDir: '../dist-mobile',
    emptyOutDir: true,
    target: 'es2017',
    minify: 'esbuild',
    sourcemap: false,
  },
});
