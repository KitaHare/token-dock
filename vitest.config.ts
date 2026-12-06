import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// GitHub 的 Windows 机器上建、删临时文件和磁盘上的 SQLite 库偶尔很慢（实时扫描），
// 迁移、Antigravity 这类测试单条会压着默认的 5 秒超时失败（#14、#16 合并时各出现过）。
// 只在那里放宽到 20 秒：本机和 macOS 照旧 5 秒，真卡住的测试仍然会超时。
const slowWindowsCi = process.env['GITHUB_ACTIONS'] === 'true' && process.platform === 'win32';

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  // 和正式构建一样关着；要测「连假 GitHub」那段的测试用依赖注入，不靠这个开关
  define: { __ENABLE_UPDATE_TEST_SERVER__: 'false' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    ...(slowWindowsCi ? { testTimeout: 20_000, hookTimeout: 20_000 } : {}),
  },
});
