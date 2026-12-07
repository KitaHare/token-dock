# 参与 TokenDock

TokenDock 由几位人类作者和各自的 AI Agent 一起维护。下面是提交改动的规则，人和 Agent 都照这份来。

## 1. 所有改动都走 PR

- 不直接推 `main`。每个改动都开 PR，这样有记录，出问题也能整个回滚。
- 从最新的 `main` 拉分支，一个 PR 只做一件事。

## 2. 小改直接提，大改先打招呼

- **小改**（主要是修 bug、改错字、小的文案或样式）：直接开 PR 就行。
- **大改**（跨平台的改动、新功能、改架构或改数据格式）：先告诉其他作者。在 PR 或 Issue 里写一份方案，包含两部分：
  - **给人看的**：要改什么、为什么、影响哪些平台、有什么风险；
  - **给 Agent 的**：对方的 Agent 可以直接照着做的建议和步骤（改哪些文件、怎么测、完成标准是什么）。
- 平台分工：
  - Windows 部分由 weit0529 维护，改动不能改变 Windows 原来的功能、界面和运行效果；
  - macOS 部分由 KitaHare 维护。
  - 改到对方的平台，要先和对方说。

## 3. 署名：写清谁改的、谁出的方案

提交说明和 PR 说明的开头，写上参与的人和 AI，分「改」和「方案」：

```
[改] KitaHare、[Claude](https://github.com/claude)  [方案] [GPT](https://github.com/codex)
修好 macOS 上菜单栏图标不刷新
```

AI 的写法统一用：

- [Claude](https://github.com/claude)
- [GPT](https://github.com/codex)
- [Gemini](https://github.com/gemini-code-assist)

没有 AI 参与的，只写人。

## 4. 推送前：测试、真机实测、审查

1. **跑测试**：本地跑通 `npm run check` 和 `npm run package`。
2. **真机实测**：在你改到的平台上实际打开用一遍，在 PR 里写明：
   - 测了哪个系统（版本、芯片）；
   - 测了哪些功能；
   - 改了界面的，附上截图。
   - 没测的照实写。
3. **大改还要 Codex 审查**：测试通过后让 Codex 审查，最多 2 轮。在 PR 里贴上审查结论，并写明每条意见是怎么处理的。

## 5. 合并

- GitHub 上的 `Windows`、`macOS` 两项自动检查要通过。
- **合并前要告知其他人类作者**，等对方知道了再合并。
- 改 `.github/` 下的文件（自动检查和规则），要由仓库所有者同意。
- 发布和打标签只由维护者做，其他人不要建 Release。
- 发版时不要改 Release 附件名（`TokenDock-win-x64.zip`、`TokenDock-mac-arm64.zip` 和各自的 `.sha256`）和标签格式 `vX.Y.Z`，改了旧版里的「检查更新」就找不到新版本。

## 6. 不要提交

- 密钥、令牌、账号、本机路径、会话内容；
- 和这次改动无关的大范围格式化。

## 7. 许可

提交的代码按仓库的 [LICENSE](LICENSE) 授权。
