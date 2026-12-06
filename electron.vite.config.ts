import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  main: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    // 检查更新的测试开关：只有 TOKENDOCK_UPDATE_TEST_BUILD=1 打的测试包能连 127.0.0.1 上的假 GitHub；正式构建里这段代码被整个删掉（第 13 轮 PLAN.md 第 1 节第 23 条）
    define: { __ENABLE_UPDATE_TEST_SERVER__: JSON.stringify(process.env['TOKENDOCK_UPDATE_TEST_BUILD'] === '1') },
    build: {
      rollupOptions: {
        // 主进程 + 数据核心进程（utilityProcess）两个入口
        input: { index: resolve('src/main/index.ts'), 'core-host': resolve('src/main/core-host/index.ts') },
      },
    },
  },
  preload: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    build: {
      // 沙箱里的预加载脚本只能是 CommonJS
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    plugins: [react()],
  },
});
