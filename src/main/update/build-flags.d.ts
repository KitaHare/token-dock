// 编译期开关（electron.vite.config.ts、vitest.config.ts 的 define）。
// 只有 TOKENDOCK_UPDATE_TEST_BUILD=1 构建出来的测试包为 true：检查更新可以改连 127.0.0.1 上的假 GitHub（PLAN.md 第 1 节第 23 条）。
// 正式构建为 false，那段代码会被整个删掉；check:network 和打包自检会确认正式产物里没有它。
declare const __ENABLE_UPDATE_TEST_SERVER__: boolean;
