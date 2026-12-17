# 参与 TokenDock

TokenDock 由多位维护者及各自使用的 AI Agent 协同维护。以下约定为仓库维护规则。

## 1. 分支与 PR 流程

- 所有改动均通过 Pull Request 提交，不直接推送至 `main` 分支。
- 从最新的 `main` 分支拉取特性分支，单个 PR 只聚焦一项独立改动。
- 修改 `.github/` 目录下的工作流、仓库配置，或调整 `CONTRIBUTING.md` 等协作规范，需经仓库所有者及其他维护者确认后方可合并。

## 2. 改动沟通与平台分工

- **直接提交**：Bug 修复、常规优化及非破坏性的新功能可直接发起 PR。
- **提前对齐**：改动涉及数据格式变更、核心架构调整或平台适配层时，请先在 Issue 或 PR 中说明改动目标、影响范围与潜在风险，待其他维护者确认后再实施。
- **平台分工**：
  - Windows 端由 weit0529 维护；
  - macOS 端由 KitaHare 维护。
  - 改动涉及对方平台实现时，请提前与维护者沟通确认。

## 3. 提交规范与署名

- **基本格式**（采用 Conventional Commits）：

  ```text
  <type>(<scope>): <简短描述>

  [正文（可选）：参与人 / AI 署名、改动原因及关键取舍]

  [脚注（可选）：Closes #123 / BREAKING CHANGE / Co-authored-by 等]
  ```

- **标题说明**：`type` 常用 `feat`、`fix`、`docs`、`refactor`、`perf`、`test`、`chore`；`scope` 可选，用于标明影响模块或平台（如 `dashboard`、`win32`、`macOS`）。
- **署名方式**：若有 AI 参与协作，在 **Commit 正文**或 **PR 描述**中按 `[改] / [方案]` 补充署名（或使用 `Co-authored-by`）。

  ```text
  fix(macOS): 修复菜单栏图标不刷新的问题

  [改] KitaHare、[Claude](https://github.com/claude)  [方案] [GPT](https://github.com/codex)
  ```

## 4. 验证与合并

- 推送前建议在本地运行 `npm run check`（或对应的类型检查与单元测试），最终以 GitHub Actions 的 `Windows` 与 `macOS` 双端检查通过为准。
- 涉及界面调整或未在另一端实机验证的改动，请在 PR 描述中注明（界面改动建议附带截图），便于对应平台维护者复核。
- 双端 CI 通过且无异议即可合并；存在跨端影响疑问时，请在 PR 中 `@` 对应维护者确认。
- 版本发布由维护者推送 `vX.Y.Z` 标签（或在 Actions 中手动运行「发布整合包」），工作流自动构建双端安装包并上传到草稿 Release，维护者核对附件后在网页上手动发布。
- 不要更改 Release 附件的文件名和 `vX.Y.Z` 标签格式，否则旧版本的端内一键更新会找不到新版本。

## 5. 注意事项

- 严禁提交密钥、令牌、账号凭据、本机路径、会话记录，以及与当前任务无关的大范围代码格式化。
- 改 `README.md` 时同步改英文版 `README.en.md`，两份的小节一一对应。

## 6. 许可

提交的代码均按仓库 [LICENSE](LICENSE) 授权。
