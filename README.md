# TokenDock

TokenDock 是一个贴在 Windows 屏幕边上的磨砂玻璃小条，可以显示：

- Claude、GPT（Codex）、Gemini（Antigravity）各自的 5 小时额度和周额度；
- 今天用了多少 token，以及按 API 单价折算的费用；
- 现在有几个会话在运行。

点开小条是一个用量仪表盘。所有数据都从本机读，程序只在本机运行。

<p>
  <img src="docs/images/dock-hover.png" alt="小条和 Claude 的悬停卡" width="230">
  <img src="docs/images/dashboard-overview.png" alt="仪表盘：总览" width="560">
</p>
<p><img src="docs/images/dashboard-trends.png" alt="仪表盘：趋势（K 线）" width="560"></p>

> 截图是设计稿，里面的数据是编的。

## 功能

- **小条**：
  - 可以竖着贴在屏幕右边，也可以横着贴在顶部；
  - 有三种摆法可选：一直浮在最上面、占一条停靠位置（别的窗口最大化时会让开）、贴边自动隐藏。
- **额度圈**：
  - 每家一个 Logo，外圈是周额度，内圈是 5 小时额度，下面写剩余的百分比；
  - DeepSeek 只显示 API 余额。
- **今日数字**：今日 token 和费用、运行中的会话数、最近一分钟平均每秒多少 token。
- **悬停卡**：鼠标移到 Logo 上会弹出，内容有：
  - 额度和重置时间；
  - 今日、本月的 token 和费用；
  - Codex 的重置卡张数；
  - 运行中的会话：标题、模型、子代理数、上下文占用。
- **仪表盘**：
  - 总览：总 token、总费用、活跃天数、每天用量热力图、按模型和按工具的占比；
  - 趋势：柱状图或 K 线，时间范围从 7 天到全部。
- **费用**：
  - 按 LiteLLM 的公开价格表折算成美元，价格表每天更新一次，单价可以在设置里改；
  - 这是按 API 价格算的，不是订阅的实际花费。
- **设置**：玻璃透明度、显示哪几家、开机自启。

## 环境

- **系统**：Windows 11。磨砂玻璃和停靠栏用的是 Windows 的系统接口，只在 Windows 11 上测过。
- **开发和打包**：需要 Node.js 24 和 npm。`npm run check` 里有两个 Python 3 脚本的自检，所以也要装 Python 3。

## 运行

```
npm install
npm run dev        # 开发模式
npm run check      # 类型检查、测试、构建、联网扫描、隐私扫描
npm run package    # 打包成 release/TokenDock-win32-x64/TokenDock.exe
```

## 读哪些本机数据

TokenDock 只读下面这些文件，不会改动它们。

| 来源 | 读什么 |
|---|---|
| Claude Code 的会话日志 `~/.claude/projects/**/*.jsonl` | 每次回复的模型名和 token 数、会话标题 |
| Codex 的会话日志 `~/.codex/sessions`、`~/.codex/archived_sessions` | token 数、5 小时和周额度、套餐名 |
| Codex 的会话标题 `~/.codex/session_index.jsonl` | 标题 |
| Antigravity 的对话库 `~/.gemini/antigravity/conversations/*.db` | 只取 token 数字和模型名，不读对话内容 |
| Antigravity 的摘要库 `~/.gemini/antigravity/conversation_summaries.db` | 只读对话 id、标题、状态、上级对话、时间这几列；不读预览、摘要和全文搜索表 |
| `~/.claude.json` | 只用文本匹配取套餐（`organizationType`）这一个字段 |
| `~/.quota-widget/claude-*.json` | Claude 的 5 小时和周额度。这些文件是一个 Claude Code 状态栏脚本写的，脚本不在本仓库里；没有这些文件，就读不到 Claude 的额度 |
| `~/.gemini/antigravity/daemon` | 本机 Antigravity 服务的端口和访问令牌，只在内存里用，不存、不写日志 |

- Claude Code 和 Codex 的数据目录，分别可以用环境变量 `CLAUDE_CONFIG_DIR`、`CODEX_HOME` 改。
- Antigravity 对话库的格式不是公开接口，token 字段的含义是推断的。Antigravity 更新以后，可能会读不到。

## 往哪里联网

| 连到哪 | 做什么 |
|---|---|
| `api.deepseek.com` | 查 DeepSeek 余额。Key 读 Windows 环境变量 `DEEPSEEK_API_KEY`，只在内存里用；没设这个变量就不查 |
| `raw.githubusercontent.com`（LiteLLM 价格表） | 每天下载一次，只下载，不发送任何本机信息 |
| `127.0.0.1` | 问本机的 Antigravity 服务要 Gemini 的额度和套餐名 |

- **重置卡**：重置卡张数是 TokenDock 启动本机 Codex 应用自带的 `codex app-server` 问到的。登录和联网都由 Codex 自己做（它会连 OpenAI），TokenDock 不读 Codex 的登录文件。
- **联网扫描**：除了上面这些，TokenDock 不连任何地方。请求只许发到上表的三个地址；`npm run check` 里的联网扫描，会检查代码和构建出的界面里有没有别的网址。

## 隐私

- 界面上不显示账号和邮箱。
- 不读 Claude、Codex 的登录令牌。
- 会话标题存进库之前会先清洗：去掉邮箱、账号 id、像令牌的长串和用户目录，最多保留 48 个字。
- 数据存在 `~/.token-dock`：用量库、设置、日志和价格表缓存。可以用环境变量 `TOKENDOCK_DATA_DIR` 换位置。

## 第三方来源

- **各家 Logo**：来自 [Lobe Icons](https://github.com/lobehub/lobe-icons)（MIT），许可文本见 `src/renderer/src/assets/logos/LICENSE.md`。
- **模型单价**：来自 [LiteLLM](https://github.com/BerriAI/litellm) 的公开价格表（MIT）。仓库里带了一份快照 `src/core/pricing/bundled-prices.json`，联网后每天更新。
- **界面图标**：[Lucide](https://lucide.dev)（ISC）。

## 贡献者

按先后顺序：

1. [weit0529](https://github.com/weit0529)：提出需求，拍板每一轮的方案，验收。
2. [Claude](https://github.com/claude)（Anthropic）：理解需求，出方案和设计稿，写界面，定接口，审查改动，测试，合并和发布。
3. [Codex](https://github.com/codex)（OpenAI）：写数据核心等后端代码，审查合并请求，做隐私审计。
4. [Gemini](https://github.com/gemini-code-assist)（Google，在 Google Antigravity 里使用）：独立出第二份方案，审设计稿的交互和文案，复核实测结果。

## 许可证

[MIT](LICENSE)
