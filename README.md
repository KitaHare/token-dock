# TokenDock

简体中文 | [English](README.en.md)

TokenDock 是一个贴在屏幕边上的磨砂玻璃悬浮栏（支持 Windows 11 与 macOS），用来看几家 AI 编程助手的用量：

- Claude、GPT（Codex）、Gemini（Antigravity）各自的 5 小时额度和周额度（有的套餐只有周额度）；
- 今天用了多少 token，以及按 API 单价折算的费用；
- 现在有几个会话在运行。

点悬浮栏上的图表按钮能打开用量仪表盘。用量都从你电脑上的日志里读，只存在本机，不会上传。程序自己联网只做三件事：查 DeepSeek 余额、更新公开的价格表，以及去 GitHub 查新版本（默认启动后和每 24 小时自动查一次版本号，只查不下，可以在设置里关掉）、在你点「立即更新」或「检查更新」时下载；另外会让本机的 Codex 查重置卡，打开 Grok 显示后让本机的 Grok Build 查额度，在你点「安装」时让本机的 Claude Code 下载额度插件。详见[往哪里联网](#往哪里联网)。

<table>
  <tr>
    <td align="center" valign="top" width="30%"><img src="docs/images/dock-hover.png" alt="悬浮栏和 Claude 的悬停卡" width="230"><br><b>悬浮栏和悬停卡</b>：鼠标移到哪一家，就显示它的额度、重置时间、用量和活跃会话。</td>
    <td align="center" valign="top" width="70%"><img src="docs/images/dashboard-overview.png" alt="仪表盘：概览" width="560"><br><b>仪表盘 · 概览</b>：总用量、折算费用、每天的热力图，以及按模型、按厂商 / 客户端 / 通道的占比。</td>
  </tr>
  <tr>
    <td align="center" valign="top" colspan="2"><img src="docs/images/dashboard-bars.png" alt="仪表盘：趋势（柱状）" width="720"><br><b>仪表盘 · 趋势（柱状）</b>：每天用了多少 token，按厂商、客户端或模型分色；图例单击切换显示，双击单独查看。</td>
  </tr>
  <tr>
    <td align="center" valign="top" colspan="2"><img src="docs/images/dashboard-trends.png" alt="仪表盘：趋势（折线）" width="720"><br><b>仪表盘 · 趋势（折线）</b>：每个厂商、客户端或模型一条线，看各自用量的走势和对比；按模型超过 6 个时，默认只显示用量前 6 个。</td>
  </tr>
</table>

> 截图里的数据都是编的：悬浮栏和仪表盘概览是设计稿，两张趋势图是程序读编造的数据截的。

## 功能

- **悬浮栏**：
  - 位置：默认竖着贴在屏幕右侧。按住悬浮栏任意位置（包括按钮上）移动即可拖到任意位置，也可以拖到其他显示器上悬浮或吸附到任意一块屏幕的四条边（左右两边是竖条，上下两边是横条），轻点按钮照常生效、拖动松手不会误触发点击，拖动时会先显示吸附后的样子。在设置、悬浮栏右键或托盘 / 菜单栏菜单里，可以一键放回当前屏幕的右侧或顶部，也可以点「居中对齐 / 回边居中」快速回正；副屏断开时会自动回到主屏；
  - 显示方式：悬浮窗口（可以自由拖动），或者停靠屏幕边缘（仅 Windows，别的窗口最大化时会让开，这时不能拖动）。另有「靠边时自动隐藏」开关：悬浮栏吸附在屏幕边上时，平时只露一条细线，鼠标移到细线上才出现；
  - macOS 全屏时，贴边的悬浮栏会自动避开程序坞、菜单栏和刘海。
- **额度圈**：
  - 每家一个 Logo，外圈是周额度，内圈是 5 小时额度，下面写剩余的百分比；Codex 使用没有 5 小时限制的套餐（如 Pro、Pro Lite）时，会自动隐藏内圈、只画外圈并只显示周额度；
  - Grok 默认不显示，在设置的「显示工具与排序」里打开；它只有周额度，要先装 [Grok Build](https://docs.grok.com/build/overview) 命令行版并登录，每 15 分钟查一次。不打开时不显示在悬浮栏、也不查额度，但 Grok Build 的 token、费用和活跃会话照常统计；
  - DeepSeek 只显示 API 余额；
  - Claude 的额度要先装上 TokenDock 自带的 [Claude 额度插件](#claude-额度插件)。没装的话读不到 Claude 的额度，但它的 token、费用和会话照常统计。
- **今日数字**：今日 token 和费用、活跃会话数、最近一分钟平均每秒多少 token。会话数和每秒 token 数是一个按钮，鼠标移上去或点一下，会弹出「活跃会话」汇总卡：各家正在跑的会话和各自每秒多少 token，按速度排，最多 8 个。
- **悬停卡**：鼠标移到 Logo 上会弹出，内容有：
  - 额度和重置时间；
  - 今日、本月的 token 和费用；
  - Codex 的重置卡张数；
  - 活跃会话：标题、模型、子代理数、上下文占用。
- **仪表盘**：
  - 概览：总 token、总费用、活跃天数、每天用量热力图、按模型的占比，以及可切换的「按厂商」「按客户端」「按通道」占比（厂商有 Claude、GPT、Gemini、DeepSeek、智谱 GLM、Kimi、通义千问、MiniMax、腾讯混元、豆包、小米 MiMo、Grok、Meta、Mistral，只看模型名、不看是在哪个客户端里用的，认不出的算「其他」；Codex、Antigravity 和 Grok Build 里认不出的内部名字分别算 GPT、Gemini 和 Grok；通道只有 Zed、DSH 的日志里会写，其余按客户端归为「默认」）；
  - 趋势：柱状图或折线图，时间范围可选 7 天到全部或「自定义」日期区间（含近 3 天、昨天、本周、本月快捷项，最长 3660 天，超 90 天按周汇总），顶部显示所选区间合计；按模型看柱状图时，同一厂商的模型连在一起，同一厂商内按单价级别由深到浅分色，图例按厂商分组；
  - 百分比：圆环图和列表展示用量占比，支持按厂商、按客户端或按模型、按 token 或费用切换，时间范围可选 1 天（今天 0 点至今）到全部或「自定义」日期区间；按模型配色在概览、趋势、百分比三个页签保持一致；
  - 记住视图：自动记住上次打开的页签、各页的分组、口径、时间范围与自定义日期区间（趋势页的图例筛选除外），关闭重开或重启后仍保留，顶栏可点「还原默认」一键恢复；
  - 除了 Claude Code、Codex、Antigravity（应用和命令行版），也统计 [Zed](https://zed.dev) 编辑器自带 Agent、DeepSeek Harness（DSH）和 Grok Build（命令行版，以及 Cursor 里的桌面版）的用量。Grok Build 自动选的模型不写具体是哪个，记作 `grok-default`，没有单价。
- **费用**：
  - 按 LiteLLM 的公开价格表折算成美元，价格表每天更新一次；单价只看模型，用各厂商的官方价，不管用量走的是哪个客户端、哪个通道，LiteLLM 还没收录官方价的，用随程序带的 models.dev 官方价补上；官方价都没有时，才用价格表里同名的第三方托管价，还是没有的可以在设置里手填；
  - 按输入长度分段计价的模型最多分两段：有三段以上的，更长的部分也按第二段算，会算少一些；
  - DeepSeek 按官方的高峰、低谷时段分别计价（低谷半价），中国法定节假日没有单独处理；按第三方托管价算的不打折；
  - 这是按 API 价格算的，不是订阅的实际花费。
- **设置**：位置（含一键「居中对齐 / 回边居中」）、显示方式和「靠边时自动隐藏」、玻璃透明度、显示工具与排序、模型单价、开机自动启动、检查更新和「自动检查更新」「发现新版本时提醒」两个开关（Windows 与 Apple 芯片 macOS）。

## 安装

支持 Windows 11（64 位）和 macOS（Apple 芯片；Intel 芯片的 Mac 请用「方法三：从源码构建」，没有实测过）。macOS 版由 [KitaHare](https://github.com/KitaHare) 维护和实测，[weit0529](https://github.com/weit0529) 没有在 macOS 上实测。Windows 安装包是一个 zip，解压出来就能用，不用管理员权限，也不写注册表（打开「开机自动启动」时除外）。

三种方法任选一种。

### 方法一：交给你的 Agent 安装（最快）

把下面这段话复制给你的 AI 编程助手（比如 Claude Code、Codex 这类能在本机运行命令的 Agent），它会替你装好。Windows 和 macOS 的话不一样，选对应的那段。

**Windows**：安装位置写在第二行，默认是 `%LOCALAPPDATA%\Programs\TokenDock`，也就是你自己用户目录下的程序文件夹。想装到别处，先改掉第二行再发。

```text
请帮我在这台 Windows 电脑上安装 TokenDock（https://github.com/weit0529/token-dock）。
安装位置：%LOCALAPPDATA%\Programs\TokenDock

请按下面的步骤直接做。只有校验不一致、或者安装位置有问题时，才停下来问我。
1. 在系统临时目录（%TEMP%）里新建一个文件夹，把安装包和校验文件下载到那里：
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-win-x64.zip
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-win-x64.zip.sha256
2. 算出安装包的 SHA256，和校验文件开头的哈希值比较（不分大小写）。不一致就删掉下载的文件，停下来告诉我。
3. 看 TokenDock.exe 有没有在运行。在运行的话，请我自己退出它（在悬浮栏或托盘图标上点右键 →「退出 TokenDock」），等我说退出了再继续；不要强行结束进程。
4. 把安装包解压到安装位置，解压后 TokenDock.exe 要直接在安装位置里：
   - 安装位置不存在就新建；
   - 里面已经有 TokenDock.exe（旧版本），直接覆盖；
   - 里面有别的文件、却没有 TokenDock.exe，先停下来问我，不要删除或覆盖里面的文件。
5. 在当前用户的开始菜单文件夹（%APPDATA%\Microsoft\Windows\Start Menu\Programs）里建一个名叫 TokenDock 的快捷方式，指向安装位置里的 TokenDock.exe。
6. 删掉第 1 步下载的文件。
7. 装 Claude 额度插件（让 TokenDock 能显示 Claude 的 5 小时和周额度）：
   - 先找外装的命令行版 Claude Code：PATH 里的 claude，或者 %USERPROFILE%\.local\bin\claude.exe、%APPDATA%\npm\claude.cmd；
   - 找不到，再找 Claude 桌面版内置的：在下面这些文件夹的 <版本号>\ 或 <版本号>\<子文件夹>\ 里找 claude.exe，取所有结果里版本号最高的那个（只看这几个文件夹，不要翻它们旁边的文件，那里有会话和登录信息）：
       %LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc\claude-code
       %LOCALAPPDATA%\Claude-Data\anthropicpbc.claude_fnn82j28hfe8t\claude-code
       %LOCALAPPDATA%\Claude-Data\claude-code
       %APPDATA%\Claude\claude-code
       %LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude-code
       %LOCALAPPDATA%\Packages\AnthropicPBC.Claude_fnn82j28hfe8t\LocalCache\Roaming\Claude\claude-code
   - 用找到的那个运行：claude plugin install tokendock-quota --marketplace weit0529/token-dock --scope user
   - 这条命令要 Claude Code 2.1.292 或更新（先用 claude --version 看一下），太旧就跳过这一步，告诉我先升级；
   - 两个都没有，就跳过这一步，告诉我没找到 Claude Code。
8. 启动安装位置里的 TokenDock.exe，不用等它退出。
9. 告诉我：
   - 实际装在哪个文件夹，写出完整路径，不要用 %LOCALAPPDATA% 这种写法；
   - Claude 额度插件装上了没有，用的是哪个 Claude Code；
   - 以后怎么启动：开始菜单里的 TokenDock，或者双击安装文件夹里的 TokenDock.exe；
   - 以后怎么卸载：开过「开机自动启动」的话先在设置里关掉，退出 TokenDock，删掉安装文件夹和开始菜单里的快捷方式；装过插件的话，用第 7 步找到的那个 claude 运行 plugin uninstall tokendock-quota；想连用量记录一起删，再删掉 %USERPROFILE%\.token-dock。

除了临时文件夹、安装位置、开始菜单里的快捷方式，以及第 7 步由 Claude Code 自己完成的插件安装，不要改动别的文件。不需要管理员权限，也不要改注册表或者打开开机自动启动。
```

**macOS（Apple 芯片）**：安装位置写在第二行，默认是 `/Applications`（应用程序）。想装到别处，先改掉第二行再发。这段话还没有在 macOS 上完整实测过。

```text
请帮我在这台 Mac 上安装 TokenDock（https://github.com/weit0529/token-dock）。
安装位置：/Applications

请按下面的步骤直接做。只有校验不一致、安装位置有问题、没有权限，或者打开时被系统拦住，才停下来问我。
1. 用 uname -m 看芯片。不是 arm64（Apple 芯片）就停下来告诉我：安装包只支持 Apple 芯片，Intel 芯片要从源码构建。macOS 低于 13 也停下来告诉我。
2. 用 mktemp -d 新建一个临时文件夹，把安装包和校验文件下载到那里：
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-mac-arm64.zip
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-mac-arm64.zip.sha256
   下载不到（这一版可能没有 macOS 安装包）就停下来告诉我。
3. 在临时文件夹里运行 shasum -a 256 -c TokenDock-mac-arm64.zip.sha256。不是 OK 就删掉下载的文件，停下来告诉我。
4. 用 pgrep -x TokenDock 看 TokenDock 有没有在运行。在运行的话，请我自己退出它（从菜单栏图标的菜单里选「退出 TokenDock」），等我说退出了再继续；不要强行结束进程。
5. 在临时文件夹里用 ditto -x -k 解压，确认得到 TokenDock.app，再装到安装位置：
   - 安装位置里没有 TokenDock.app，就用 ditto 复制过去；
   - 已经有 TokenDock.app，先看它 Contents/Info.plist 里的 CFBundleIdentifier：是 com.electron.tokendock（旧版本），就先把旧的移进临时文件夹，再复制新的；不是，就停下来问我；
   - 没有写入权限就停下来问我，不要用 sudo。
6. 打开安装位置里的 TokenDock.app：open <安装位置>/TokenDock.app，再用 pgrep -x TokenDock 看有没有启动。
   - 没启动，或者系统提示「已损坏」「无法验证开发者」：安装包没有 Apple 签名和公证，所以会被拦。先用 xattr -p com.apple.quarantine 看它有没有下载隔离标记，把结果告诉我，等我同意以后，才对这一个应用运行 xattr -dr com.apple.quarantine <安装位置>/TokenDock.app，再打开一次；
   - 还是打不开就停下来告诉我，并把移走的旧版本放回原处。不要关闭 Gatekeeper，不要改系统安全设置，不要重新签名。
7. 启动成功以后，删掉临时文件夹（包括移走的旧版本）。
8. 装 Claude 额度插件（让 TokenDock 能显示 Claude 的 5 小时和周额度）：
   - 先找外装的命令行版 Claude Code：PATH 里的 claude，或者 ~/.local/bin/claude、/opt/homebrew/bin/claude、/usr/local/bin/claude；
   - 找不到，再找 Claude 桌面版内置的：在 ~/Library/Application Support/Claude/claude-code 的 <版本号>/ 或 <版本号>/<子文件夹>/ 里找 claude.app/Contents/MacOS/claude 或 claude，取版本号最高的那个（只看 claude-code 这个文件夹，不要翻它旁边的文件，那里有会话和登录信息）；
   - 用找到的那个运行：claude plugin install tokendock-quota --marketplace weit0529/token-dock --scope user
   - 这条命令要 Claude Code 2.1.292 或更新（先用 claude --version 看一下），太旧就跳过这一步，告诉我先升级；
   - 两个都没有，就跳过这一步，告诉我没找到 Claude Code。
9. 告诉我：
   - 实际装在哪里，写出完整路径；
   - 打开时有没有被系统拦住，有没有去掉隔离标记；
   - Claude 额度插件装上了没有，用的是哪个 Claude Code；
   - 以后怎么启动：在「应用程序」里或用聚焦搜索打开 TokenDock；
   - 以后怎么卸载：开过「开机自动启动」的话先在设置里关掉，退出 TokenDock，删掉 TokenDock.app；装过插件的话，用第 8 步找到的那个 claude 运行 plugin uninstall tokendock-quota；想连用量记录一起删，再删掉 ~/.token-dock。

除了临时文件夹、安装位置里的 TokenDock.app，以及第 8 步由 Claude Code 自己完成的插件安装，不要改动别的文件。不需要管理员权限，不要打开开机自动启动，不要读取 ~/.token-dock 里的内容。
```

### 方法二：下载解压直接用

**Windows**：

1. 打开 [Releases 页面](https://github.com/weit0529/token-dock/releases/latest)，下载 `TokenDock-win-x64.zip`。想核对文件有没有下坏，再下载 `TokenDock-win-x64.zip.sha256`。
2. （可选）核对：在下载文件夹里打开 PowerShell，运行 `Get-FileHash .\TokenDock-win-x64.zip -Algorithm SHA256`，看结果和 `.sha256` 文件开头的哈希值是不是一样（不分大小写）。
3. 如果是升级旧版，先退出正在运行的 TokenDock。然后在 zip 上点右键 →「全部解压缩」，解压到一个固定的文件夹，比如 `D:\Apps\TokenDock`。不要在压缩包里直接双击运行。
4. 双击解压出来的 `TokenDock.exe`。Windows 提示「Windows 已保护你的电脑」时，点「更多信息」→「仍要运行」。之后悬浮栏会出现在屏幕右侧。
5. 用 Claude Code 的话，再装上 [Claude 额度插件](#claude-额度插件)：单击托盘图标打开设置（macOS 从菜单栏图标的菜单里选「设置…」），在「Claude 额度插件」那一行点「安装」。

**macOS（Apple 芯片）**：安装包没有 Apple 签名和公证，第一次打开会被系统拦住，要在终端放行一次。下面的步骤由 KitaHare 提供，还没有从下载后完整实测过。

1. 从 [Releases 页面](https://github.com/weit0529/token-dock/releases/latest)下载 `TokenDock-mac-arm64.zip` 和 `TokenDock-mac-arm64.zip.sha256`，放在同一个文件夹。
2. 在那个文件夹里打开终端，核对文件：`shasum -a 256 -c TokenDock-mac-arm64.zip.sha256`，显示 `OK` 再继续。
3. 如果是升级旧版，先退出正在运行的 TokenDock。解压，把 `TokenDock.app` 拖进「应用程序」（`/Applications`）。
4. 在终端运行一次 `xattr -dr com.apple.quarantine /Applications/TokenDock.app`，再打开 TokenDock。这条命令只对 TokenDock 去掉系统的下载隔离标记。

### 方法三：从命令行安装（从源码构建）

适合想自己构建、或者想改代码的人。需要先装 [Git](https://git-scm.com) 和 [Node.js](https://nodejs.org) 24。

1. 打开 PowerShell（macOS 打开终端），切到你想放源码的文件夹，运行下面四行。`npm install` 会下载 Electron，大约 100 MB。

   ```powershell
   git clone https://github.com/weit0529/token-dock.git
   cd token-dock
   npm install
   npm run package
   ```

2. 构建好的程序在 `release\TokenDock-win32-x64\`（Windows）或 `release/TokenDock-darwin-<arch>/TokenDock.app`（macOS）里。整个文件夹或 `.app` 可以留在原地，也可以挪到别处（macOS 可拖进 `/Applications`）。
3. Windows 双击里面的 `TokenDock.exe`，macOS 打开 `TokenDock.app`，悬浮栏会出现在屏幕右侧。
4. 用 Claude Code 的话，再装上 [Claude 额度插件](#claude-额度插件)：在设置里点「安装」，或者直接运行 `claude plugin install tokendock-quota --marketplace weit0529/token-dock`。
5. 以后重新打包之前，先退出从这个文件夹启动的 TokenDock，不然文件被占用，打包会失败。

### 安装遇到问题

- **校验不一致**：不要解压，也不要运行。重新下载一次再核对；还是不一致，请到仓库的 [Issues](https://github.com/weit0529/token-dock/issues) 反馈。
- **Windows 提示「Windows 已保护你的电脑」**：`TokenDock.exe` 没有数字签名，第一次运行时 Windows 会拦一下。确认安装包是从本仓库的 Releases 下载、校验也一致以后，点「更多信息」→「仍要运行」。
- **提示文件被占用、无法覆盖**：旧版 TokenDock 还在运行。在悬浮栏上点右键，或者右键托盘图标（可能收在任务栏右下角的 `^` 里）→「退出 TokenDock」，然后再试一次。
- **Claude 的额度一直不显示**：
  1. 先到设置里看「Claude 额度插件」装上没有；
  2. 装上了的话，在新开的 Claude Code 会话里回复一次；
  3. Claude Code 版本太旧时，插件不会运行，先升级（最低版本见 [Claude 额度插件](#claude-额度插件)）；
  4. 用 API Key（不是 Pro、Max 这类订阅）登录 Claude Code 时，Claude Code 本身就没有额度数据，这种情况显示不了。

## 用起来

- **打开仪表盘**：点悬浮栏上的图表按钮，或者在悬浮栏、托盘图标上点右键 →「打开仪表盘」。仪表盘会自动记住上次的页签、各页的分组、口径、时间范围和自定义日期区间（趋势页的图例筛选除外），想回到默认视图可点顶栏的「还原默认」；在「趋势」和「百分比」页选「自定义」可按近 3 天、昨天、本周、本月或任意起止日期（最长 3660 天）查看统计。
- **挪悬浮栏**：按住悬浮栏任意位置（包括按钮上）移动即可拖动，轻点按钮照常生效、拖动松手不会误触；支持拖到其他显示器，拖到任意一块屏幕边附近会显示吸附后的样子，松手就贴上去，放在屏幕中间就停在那里。贴边偏移时可在设置「位置」旁，或在悬浮栏右键、托盘 / 菜单栏菜单里点「居中对齐」回到当前屏幕该边正中，自由悬浮时点「回边居中」回到当前屏幕边上居中，点「屏幕右侧 / 屏幕顶部」也会在当前所在屏幕生效（副屏断开后自动回到主屏）。选了「停靠屏幕边缘」时不能拖，也不显示居中按钮。
- **设置**：Windows 单击托盘图标，macOS 从菜单栏图标的菜单里选「设置…」，或者在悬浮栏上点右键 →「设置…」。可以改位置（含一键「居中对齐 / 回边居中」）、显示方式和「靠边时自动隐藏」、透明度、显示工具与排序、模型单价，也可以打开「开机自动启动」。
- **Claude 额度插件**（用 Claude Code 的话要装）：在设置里「Claude 额度插件」那一行点「安装」，再在新开的 Claude Code 会话里回复一次，就会显示 Claude 的 5 小时和周额度。它做什么、其他装法、版本要求和卸载，见下面的 [Claude 额度插件](#claude-额度插件)。
- **DeepSeek 余额**（可选）：Windows 在开始菜单搜索「编辑账户的环境变量」，新建用户变量 `DEEPSEEK_API_KEY`；macOS 将 Key 写入 `~/.token-dock/deepseek.key` 并运行 `chmod 600 ~/.token-dock/deepseek.key`（或设置环境变量 `DEEPSEEK_API_KEY`），Windows 的环境变量和 macOS 的密钥文件保存后，点悬浮栏上的刷新按钮就能生效，不用重启 TokenDock；macOS 用环境变量的，要从设了这个变量的终端重新启动 TokenDock 才生效。都没设、但装了 DSH 时，会用 DSH 凭据文件里的 `DEEPSEEK_API_KEY`。不用 DeepSeek 的话，可以在设置里隐藏它（隐藏后不会读凭据文件，也不会查余额）。
- **退出**：在悬浮栏上点右键，或者右键托盘图标（可能收在任务栏右下角的 `^` 里）→「退出 TokenDock」。

### Claude 额度插件

Claude Code 不会把 5 小时和周额度写进本机文件。TokenDock 自带一个 Claude Code 插件 `tokendock-quota` 来做这件事：

- **它做什么**：Claude Code 每次回复后，插件把 Claude Code 自己收到的额度写到 `%USERPROFILE%\.token-dock\claude-quota\`，TokenDock 再去读；
- **它不做什么**：不发任何请求，不读对话，也不读登录信息。代码在 [`claude-plugin/`](claude-plugin)；
- **对哪些 Claude Code 生效**：命令行版和 Claude 桌面版内置的 Claude Code 共用 `~/.claude`，装一次两边都生效；VS Code 扩展的聊天面板也支持运行这类插件（见[官方文档](https://code.claude.com/docs/en/plugins/mods/overview#where-mods-run)）。Claude 桌面版里的 WSL 会话不运行插件，SSH 会话不运行只装在本机的插件。以上按 Claude Code 官方文档；实际测过的是 Windows 上 Claude 桌面版内置的 Claude Code；
- **版本要求**（Claude Code 的版本）：
  - 插件要能运行：命令行版 2.1.287 或更新，Claude 桌面版内置的 2.1.286 或更新；
  - 装插件：在 TokenDock 里装、或者在终端运行 `claude plugin install …`，要 2.1.292 或更新，版本太旧时 TokenDock 会提示你先升级；在 Claude Code 会话里输入 `/plugin install …`，要 2.1.275 或更新。

三种装法，任选一种：

1. **在 TokenDock 里装**：单击托盘图标打开设置（macOS 从菜单栏图标的菜单里选「设置…」），在「Claude 额度插件」那一行点「安装」。TokenDock 会先找外装的命令行版 Claude Code，找不到再找 Claude 桌面版内置的，然后让它从 GitHub 下载插件。
2. **在命令行版 Claude Code 里装**：在 Claude Code 里输入下面这行，按 `y` 添加插件市场，再选用户范围：

   ```text
   /plugin install tokendock-quota --marketplace weit0529/token-dock
   ```

   也可以直接在终端里运行 `claude plugin install tokendock-quota --marketplace weit0529/token-dock`。
3. **在 Claude 桌面版里装**：点输入框旁边的 + → Plugins → 添加插件市场，填 `weit0529/token-dock`，再添加 `tokendock-quota`。

装好以后，在新开的 Claude Code 会话里回复一次，TokenDock 就会显示 Claude 的额度。

要卸载插件：
- **装了命令行版**：运行 `claude plugin uninstall tokendock-quota`。
- **只有 Claude 桌面版**：在输入框旁边点 + → Plugins，在插件管理里删掉 `tokendock-quota`。也可以用桌面版内置的 Claude Code 运行同一条命令，它的 `claude.exe` 在「方法一」第 7 步列的某个 `claude-code` 文件夹里：

  ```powershell
  & "<上面那个 claude.exe 的完整路径>" plugin uninstall tokendock-quota
  ```

## 更新

### 怎么更新

**Windows（v0.4.0 起）**：

1. 打开设置（单击托盘图标，或在悬浮栏上右键 →「设置…」），在「常规」页最下面能看到当前版本号。
2. 点「检查更新」。从 v0.7.1 起，TokenDock 默认（含从旧版升级）会在启动后约 30 秒、以及程序开着时每 24 小时自动查一次 GitHub 上最新正式版的版本号（**只查版本号，不会自动下载**）。查到新版本时，悬浮栏齿轮按钮会出现小圆点，托盘菜单和悬浮栏右键菜单最上面会多一项「发现新版本 x.y.z…」，设置「常规」页的「更新」一节会显示新版本号和「立即更新」，悬浮栏旁也会弹出提醒卡片，可选「立即更新」「跳过此版本」（跳过后可在设置里点「恢复提醒」撤回，手动点「检查更新」不受影响）或「稍后」。不想自动查，在「常规」页最下面关掉「自动检查更新」，之后只有点「检查更新」才联网；只是不想弹卡片，关掉「发现新版本时提醒」。
3. GitHub 上有比本机新的正式版时，TokenDock 会自动下载、核对 `.sha256` 校验值、解压，然后退出、换上新版本并重新打开。下载和解压时随时可以点「取消」；关掉设置窗口也会继续。
4. 程序路径不变，开过的「开机自动启动」照旧有效；`%USERPROFILE%\.token-dock` 里的用量记录和设置不动。

要注意：

- **v0.4.0 要手动装一次**：现在用的是 v0.3.1 或更早的版本，先用上面的方法一或方法二装一次 v0.4.0，以后的新版本才能一键更新。
- **单独放、可写、留空间**：一键更新会换掉整个程序文件夹，所以要把 TokenDock 单独放在一个文件夹里（比如 `D:\Apps\TokenDock` 或 `%LOCALAPPDATA%\Programs\TokenDock`），不要直接解压在盘根目录、用户文件夹、桌面、下载、文档、`Program Files`、`Windows` 或临时文件夹里，也不要往程序文件夹里放自己的文件。程序文件夹和它的上一级都要能写入，所在的盘至少留出安装包 4 倍（不少于 650 MB）的空间。不满足时 TokenDock 会说明原因，不会动程序文件夹。
- **出问题会退回**：网络断开、校验不一致、文件被占用、被杀毒软件拦下时，会显示原因和「打开下载页面」按钮，可以去 GitHub 手动下载。新版本启动不起来时，会自动换回旧版本，并打开设置说明原因。

**macOS（Apple 芯片，v0.4.1 起）**：

1. 从菜单栏图标的菜单里选「设置…」（或在悬浮栏上右键 →「设置…」），在「常规」页最下面点「检查更新」。自动检查和提醒同 Windows（菜单栏菜单最上面那一项代替托盘菜单），同样可以在设置里关掉。
2. 有新正式版时，TokenDock 会自动下载 `TokenDock-mac-arm64.zip`、核对 `.sha256` 校验值、用系统 `ditto` 解压并检查 `.app` 的目录结构、符号链接、`Info.plist` 里的标识和版本号（安装包没有签名，不做签名校验），然后退出、替换 `TokenDock.app` 并自动重启。`~/.token-dock` 里的用量记录和设置不动。
3. 需满足：`TokenDock.app` 放在当前用户有写权限的目录（例如 `/Applications`），且不在系统随机化路径（App Translocation）或只读磁盘映像内，所在磁盘至少留出安装包 4 倍（不少于 650 MB）空间；不要在 `TokenDock.app` 顶层混放其他文件。
4. v0.4.0 及更早的 Mac 版没有这个功能：先用上面的方法一或方法二装一次 v0.4.1 或更新的版本，以后才能一键更新。
5. Intel 芯片的 Mac 不支持端内一键更新（设置里不显示「更新」一节，也不会自动检查更新），请按[方法三](#方法三从命令行安装从源码构建)从源码构建。

### 更新出问题怎么手动改回旧版

新版本起不来时 TokenDock 会自己换回旧版本。只有在换文件夹的那一瞬间断电、死机，才可能出现原来的程序文件夹不见了或打不开、而备份还在的情况。这时按下面做：

**Windows**：

1. 在任务管理器里确认没有在运行的 `TokenDock.exe`，有就先结束它。
2. 打开**程序文件夹的上一级**（比如原来放在 `D:\Apps\TokenDock`，就打开 `D:\Apps`）。
3. 找到 `.tokendock-update-backup-` 开头的文件夹（后面是 12 位字母数字），点进去确认里面有 `TokenDock.exe`。
4. 原来的 `TokenDock` 文件夹还在、但打不开或文件不全的，先把它挪走或删掉。
5. 把 `.tokendock-update-backup-…` 改名成原来的程序文件夹名（比如 `TokenDock`），再双击里面的 `TokenDock.exe`。
6. 旁边还有 `.tokendock-update-work-…` 文件夹的，可以删掉；不删的话，TokenDock 下次启动时会清掉放了超过 10 分钟的。

**macOS**：

1. 在活动监视器里确认没有在运行的 `TokenDock` 进程，有就先退出。
2. 打开 `TokenDock.app` 所在的上一级文件夹（比如 `/Applications`），按 `Command + Shift + .` 显示隐藏文件。
3. 找到 `.tokendock-update-backup-` 开头的文件夹（后面是 12 位字母数字），把损坏的 `TokenDock.app` 移走后，把该备份文件夹改名为 `TokenDock.app` 即可重新打开。
4. 旁边的 `.tokendock-update-work-…` 可删掉，或等下次启动自动清理。

用量记录和设置在 `%USERPROFILE%\.token-dock`（macOS 为 `~/.token-dock`）里，不受影响。连备份文件夹也没有的，到 [Releases 页面](https://github.com/weit0529/token-dock/releases/latest)重新下载。

## 卸载

1. 如果打开过「开机自动启动」，先到设置里把它关掉。
2. 退出 TokenDock。
3. 删掉安装文件夹（macOS 是 `/Applications/TokenDock.app`）。用方法一装的，再删掉开始菜单里的 TokenDock 快捷方式。快捷方式在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs` 里；也可以在开始菜单搜索 TokenDock，右键 →「打开文件位置」找到它。
4. 装过 Claude 额度插件的话，按 [Claude 额度插件](#claude-额度插件) 一节最后的办法卸载它。
5. 想连用量记录、设置、日志和插件写的额度文件一起清掉，再删掉 `%USERPROFILE%\.token-dock` 文件夹（macOS 是 `~/.token-dock`）。

## 读哪些本机数据

TokenDock 只读下面这些文件，不会改动它们。表里的 `~` 指你的用户文件夹 `%USERPROFILE%`，比如 `C:\Users\你的用户名`。

| 来源 | 读什么 |
|---|---|
| Claude Code 的会话日志 `~/.claude/projects/**/*.jsonl` | 每次回复的模型名和 token 数、会话标题 |
| Codex 的会话日志 `~/.codex/sessions`、`~/.codex/archived_sessions`（含新版 Codex 压缩过的 `.jsonl.zst`） | token 数、5 小时和周额度、套餐名 |
| Codex 的会话标题 `~/.codex/session_index.jsonl` | 标题 |
| Antigravity 的对话库 `~/.gemini/antigravity/conversations/*.db`、`~/.gemini/antigravity-acp/conversations/*.db`、`~/.gemini/antigravity-cli/conversations/*.db` | 只取 token 数字和模型名，不读对话内容 |
| Antigravity 的摘要库 `~/.gemini/antigravity/conversation_summaries.db` | 只读对话 id、标题、状态、上级对话这几列；不读预览、摘要和全文搜索表 |
| Zed 的对话库 `threads.db`：Windows `%LOCALAPPDATA%\Zed\threads\threads.db`，macOS `~/Library/Application Support/Zed/threads/threads.db`，Linux `$XDG_DATA_HOME/zed/threads/threads.db`（没设时 `~/.local/share/zed/threads/threads.db`） | 每个对话的标题，以及模型名、通道和 token 数（在内存里解压对话数据后只取这几样）；对话内容不存 |
| DSH（DeepSeek Harness）的会话日志 `~/.dsh/sessions/**/session*.jsonl.zstd` | 每次回复的模型名、通道、时间和 token 数，会话标题，上下文上限；对话内容不存 |
| DSH 的凭据文件 `~/.dsh/.credentials.yaml`（可选） | 只在设置里显示 DeepSeek 且没设 DeepSeek Key 时读，只取 `refs` 下的 `DEEPSEEK_API_KEY` 来查余额，只在内存里用，不存、不写日志 |
| Grok Build 命令行版的 `~/.grok/agent-host/sessions/*/usage.json` 和 `meta.json` | 每轮对话的模型名、时间和 token 数，会话标题 |
| Grok Build 桌面版的 `~/.grok/agent-host-daemon/daemon.log` 和 `sessions/*/meta.json` | 每次请求的模型名、时间、token 数和上下文上限，会话标题。这是它的调试日志，Grok 更新以后可能会读不到 |
| `~/.claude.json` | 只用文本匹配取套餐（`organizationType`）这一个字段 |
| `~/.token-dock/claude-quota/claude-*.json` | Claude 的 5 小时和周额度，由 [Claude 额度插件](#claude-额度插件)写出。没有这些文件只影响 Claude 的额度，不影响它的 token、费用和会话统计 |
| `~/.gemini/antigravity/daemon` | 本机 Antigravity 服务的端口和访问令牌，只在内存里用，不存、不写日志 |
| `~/.token-dock/deepseek.key`（仅 macOS，可选） | DeepSeek API Key（须为当前用户拥有的普通文件且权限为 `0600`），只在内存里用，不存、不写日志 |

- Claude Code、Codex、DSH 和 Grok Build 的数据目录，分别可以用环境变量 `CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`DSH_HOME`、`GROK_HOME` 改。
- Antigravity 对话库的格式不是公开接口，token 字段的含义是推断的。Antigravity 更新以后，可能会读不到。

## 往哪里联网

| 连到哪 | 做什么 |
|---|---|
| `api.deepseek.com` | 查 DeepSeek 余额（在设置里隐藏 DeepSeek 时不读 DSH 凭据文件，也不查）。Key 在 Windows 读环境变量 `DEEPSEEK_API_KEY`，在 macOS 读环境变量 `DEEPSEEK_API_KEY` 或权限为 `0600` 的 `~/.token-dock/deepseek.key`，都没有时读 DSH 的 `~/.dsh/.credentials.yaml`，只在内存里用；都没设就不查 |
| `raw.githubusercontent.com`（LiteLLM 价格表） | 每天下载一次，只下载，不发送任何本机信息 |
| `api.github.com`、`github.com` 和 GitHub 的附件服务器（只认本仓库 `weit0529/token-dock`） | **默认启动后约 30 秒和程序开着时每 24 小时查一次最新正式版的版本号**（在设置里关掉「自动检查更新」后，只在你点「检查更新」时才查）；只有你点「立即更新」或「检查更新」才下载本平台的安装包和 `.sha256` 校验文件；走系统代理。下载跳转只放行 4 个固定的 HTTPS 附件域名：`release-assets.githubusercontent.com`、`objects.githubusercontent.com`、`objects-origin.githubusercontent.com`、`github-releases.githubusercontent.com` |
| `127.0.0.1`（本机，不出网） | 问本机的 Antigravity 服务要 Gemini 的额度和套餐名 |

- **检查更新还会做的两件事**：失败或取消后点「打开下载页面」，只用默认浏览器打开固定地址 `https://github.com/weit0529/token-dock/releases/latest`；换程序目录时，Windows 会启动系统自带的 PowerShell 跑替换脚本，macOS 会调用系统自带的 `ditto` 解压并用 `/bin/sh` 跑替换脚本（换包、重新打开、失败时换回）。
- **重置卡**：重置卡张数是 TokenDock 启动本机 Codex 应用自带的 `codex app-server` 问到的。登录和联网都由 Codex 自己做（它会连 OpenAI），TokenDock 不读 Codex 的登录文件。
- **Grok 额度**：打开 Grok 的显示后，TokenDock 每 15 分钟运行一次本机 Grok Build 的 `grok usage --json`。登录和联网都由 Grok Build 自己做（它会连 xAI），TokenDock 不读它的登录文件。
- **Claude 额度插件**：
  - 打开设置时，TokenDock 会运行一次本机 Claude Code 的 `claude plugin list`，看插件装没装；
  - 只有你点了「安装」，才会运行 `claude plugin install`，由 Claude Code 自己从 GitHub 下载插件。TokenDock 自己不发请求；
  - 插件装好以后也不联网。
- **联网扫描**：除了上面这些，TokenDock 不连任何地方。请求只许发到上表的固定地址；`npm run check` 里的联网扫描，会检查代码和构建出的界面里有没有别的网址，以及打开浏览器、启动别的程序的代码是不是只在允许的那几处。

## 隐私

- 界面上不显示账号和邮箱。
- 不读 Claude、Codex、Grok 的登录令牌。
- 会话标题存进库之前会先清洗：去掉邮箱、账号 id、像令牌的长串和用户目录，最多保留 48 个字。
- 数据存在 `%USERPROFILE%\.token-dock`：用量库、设置、日志、价格表缓存和更新检查记录。可以用环境变量 `TOKENDOCK_DATA_DIR` 换位置。

## 开发

```powershell
npm run dev        # 开发模式
npm run check      # 类型检查、测试、构建、联网扫描、隐私扫描（要装 Python 3；核对脚本读 Codex 压缩日志 .jsonl.zst 、Zed 对话库和 DSH 日志的那部分要 3.14+）
npm run package    # 打包成 release/TokenDock-win32-x64/TokenDock.exe（Windows）或 release/TokenDock-darwin-<arch>/TokenDock.app（macOS）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-release-zip.ps1   # Windows：做成发布用的 zip 和校验文件
bash scripts/make-release-zip-mac.sh                                               # macOS：做成发布用的 zip 和校验文件
claude plugin validate .           # 检查 Claude 额度插件和插件市场文件
claude plugin test claude-plugin   # 跑 Claude 额度插件自己的测试
```

## 第三方来源

- **各家 Logo**：来自 [Lobe Icons](https://github.com/lobehub/lobe-icons)（MIT），许可文本见 `src/renderer/src/assets/logos/LICENSE.md`。
- **模型单价**：来自 [LiteLLM](https://github.com/BerriAI/litellm) 的公开价格表（MIT）。仓库里带了一份快照 `src/core/pricing/bundled-prices.json`，联网后每天更新；LiteLLM 没有的官方价取自 [models.dev](https://github.com/anomalyco/models.dev)（MIT），放在 `src/core/pricing/extra-prices.json`，发版前更新，程序运行时不连 models.dev。
- **界面图标**：[Lucide](https://lucide.dev)（ISC）。
- **安装包里的 Electron 和 Chromium**：许可文本在安装包里的 `LICENSE` 和 `LICENSES.chromium.html`。

## 贡献者

**作者**（并列）：

- [weit0529](https://github.com/weit0529)：负责初版和 Windows 端；提出需求，拍板每一轮的方案，验收。
- [KitaHare](https://github.com/KitaHare)：负责 macOS 端的适配及修正、测试与实机验证。

**AI 协作**：

1. [Claude](https://github.com/claude)（Anthropic，在 Claude Code 里使用）：理解需求，出方案和设计稿，写界面，定接口，审查改动，测试，合并和发布。
2. [GPT](https://github.com/codex)（OpenAI，在 Codex 里使用）：写数据核心等后端代码，审查合并请求，做隐私审计。
3. [Gemini](https://github.com/gemini-code-assist)（Google，在 Google Antigravity 里使用）：独立出第二份方案，审设计稿的交互和文案，复核实测结果。

## 许可证

[MIT](LICENSE)。安装包里的许可文本是 `TokenDock-LICENSE.txt`。

## 参与改进

TokenDock 会持续改进和迭代。发现问题、有想法、想加功能，欢迎大大方方地提 [Issue](https://github.com/weit0529/token-dock/issues) 和 [PR](https://github.com/weit0529/token-dock/pulls)。

提 PR 之前，请先到 [Pull requests](https://github.com/weit0529/token-dock/pulls?q=is%3Apr) 里搜一下，包括已经关闭的，看看有没有人提交过相似的改动。

PR 会在 GitHub 的 Windows 和 macOS 机器上自动跑一遍检查和打包自检。外部 PR 要等作者看过、批准以后才会开始跑。
