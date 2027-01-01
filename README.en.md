# TokenDock

[简体中文](README.md) | English

TokenDock is a frosted-glass floating bar that sits along the edge of your screen (for Windows 11 and macOS) to track usage across AI coding assistants:

- 5-hour and weekly quotas for Claude, GPT (Codex), and Gemini (Antigravity) (some plans only have a weekly quota);
- Today's token usage and estimated cost based on API pricing;
- How many sessions are currently running.

Click the 「打开仪表盘」(Open dashboard) chart button on the floating bar to open a usage dashboard. All usage data is read from logs on your computer, stored locally only, and never uploaded. On its own, the app only connects to the internet for three things: checking your DeepSeek balance, updating the public pricing table, and checking GitHub for new releases (by default it checks the version number once shortly after startup and every 24 hours, without downloading; you can turn this off in Settings) and downloading when you click 「立即更新」(Update now) or 「检查更新」(Check for updates). Separately, it asks your local Codex for reset cards, asks your local Grok Build for its quota once you show Grok, and invokes your local Claude Code to download the quota plugin when you click 「安装」(Install). See [Network Connections](#network-connections) for details.

<table>
  <tr>
    <td align="center" valign="top" width="30%"><img src="docs/images/dock-hover.png" alt="Floating bar and Claude hover card" width="230"><br><b>Floating bar &amp; hover card</b>: Hover over any provider to view its quota, reset time, usage, and active sessions.</td>
    <td align="center" valign="top" width="70%"><img src="docs/images/dashboard-overview.png" alt="Dashboard: Overview" width="560"><br><b>Dashboard · Overview</b>: Total usage, estimated cost, daily heatmap, and breakdown by model and by vendor, client, or channel.</td>
  </tr>
  <tr>
    <td align="center" valign="top" colspan="2"><img src="docs/images/dashboard-bars.png" alt="Dashboard: Trends (Bar)" width="720"><br><b>Dashboard · Trends (Bar)</b>: Daily token usage color-coded by vendor, client, or model; click a legend item to toggle visibility, or double-click to isolate it.</td>
  </tr>
  <tr>
    <td align="center" valign="top" colspan="2"><img src="docs/images/dashboard-trends.png" alt="Dashboard: Trends (Line)" width="720"><br><b>Dashboard · Trends (Line)</b>: One line per vendor, client, or model to compare usage trends; when viewing more than 6 models, only the top 6 by usage are shown by default.</td>
  </tr>
</table>

> All data shown in the screenshots is mock data: the floating bar and dashboard overview are design mockups, and the two trend charts were captured from the app reading synthetic data.

## Features

- **Floating bar**:
  - Position: Docks vertically to the right edge of your screen by default. Press and drag anywhere on the floating bar (including on buttons) to move it freely—including across multiple displays—while short clicks on buttons work normally and releasing a drag will not accidentally trigger a click. Drop it near any of the four edges of any display to snap automatically (vertical on the left/right edges, horizontal on the top/bottom edges), with a live preview of the snapped layout while dragging. From Settings, the floating bar's right-click menu, or the tray / menu bar menu, you can snap it to the right or top edge of its current display in one click, or click 「居中对齐 / 回边居中」(Center align / Snap to edge center) to re-center it; if a secondary display is disconnected, it falls back to the primary display;
  - Display mode: 「悬浮窗口」(Floating window, freely draggable), or 「停靠屏幕边缘」(Dock to screen edge) (Windows only—maximized windows yield space to it, and dragging is disabled in this mode). Also includes a 「靠边时自动隐藏」(Auto-hide when docked) toggle: when snapped to a screen edge, it collapses to a thin edge strip and reveals itself when you hover over the strip;
  - In macOS full-screen mode, an edge-snapped floating bar automatically avoids the Dock, menu bar, and notch.
- **Quota rings**:
  - One logo per provider: the outer ring shows the weekly quota, the inner ring shows the 5-hour quota, and the remaining percentage is shown underneath. When Codex is on a plan without a 5-hour limit (such as Pro or Pro Lite), the inner ring is hidden automatically, drawing only the outer ring and showing only the weekly quota;
  - Grok is hidden by default; turn it on under 「显示工具与排序」(Visible tools and order) in Settings. It only has a weekly quota and requires the [Grok Build](https://docs.grok.com/build/overview) CLI, signed in; it is queried every 15 minutes. While hidden, it is not shown on the floating bar and its quota is not queried, but Grok Build's tokens, cost, and active sessions are still tracked as usual;
  - DeepSeek displays its API balance only;
  - Claude's quota requires installing TokenDock's bundled [Claude Quota Plugin](#claude-quota-plugin). Without it, Claude's quota cannot be read, though its tokens, cost, and sessions are still tracked as usual.
- **Today's stats**: Today's tokens and cost, active session count, and average tokens per second over the last minute. The session count and tokens/sec readout doubles as a button—hover or click it to open the 「活跃会话」(Active sessions) summary card listing running sessions across all providers and their individual tokens/sec, sorted by speed (up to 8).
- **Hover card**: Appears when hovering over a provider's logo, showing:
  - Quotas and reset times;
  - Today's and this month's tokens and cost;
  - Number of Codex reset cards;
  - Active sessions: title, model, subagent count, and context usage.
- **Dashboard**:
  - 「概览」(Overview): Total tokens, total cost, active days, daily usage heatmap, breakdown by model, and a switchable breakdown by 「按厂商」(vendor), 「按客户端」(client), or 「按通道」(channel). Vendors are Claude, GPT, Gemini, DeepSeek, Zhipu GLM, Kimi, Qwen, MiniMax, Tencent Hunyuan, Doubao, Xiaomi MiMo, Grok, Meta, and Mistral, decided by model name regardless of which client was used, with unrecognized models under Other; unrecognized internal names in Codex, Antigravity, and Grok Build count as GPT, Gemini, and Grok respectively. Only Zed and DSH logs record a channel; everything else is listed as each client's default;
  - 「趋势」(Trends): Bar or line charts, with time ranges from 7 days to All time plus 「自定义」(Custom) date ranges (quick presets for Last 3 days, Yesterday, This week, and This month, or any start/end dates up to 3,660 days; aggregated weekly beyond 90 days), with a period summary line above the chart; in the 「按模型」(By model) bar chart, models from the same provider are stacked together and shaded from dark to light by unit-price tier, with the legend grouped by provider;
  - 「百分比」(Share): Donut chart and list showing usage share by vendor, client, or model, and by tokens or cost, with time ranges from 1 day (since 00:00 today) to All time plus 「自定义」(Custom) date ranges; per-model colors stay consistent across all three tabs;
  - Remembered view: Automatically remembers your last tab, per-tab grouping, metric, time range, and custom date ranges (except Trends legend filters) across reopening and restarts, with a 「还原默认」(Reset to default) button in the header;
  - In addition to Claude Code, Codex, and Antigravity (the app and the CLI), it also tracks usage from the built-in Agent in the [Zed](https://zed.dev) editor, from DeepSeek Harness (DSH), and from Grok Build (the CLI, and the desktop version inside Cursor). When Grok Build picks the model automatically it does not record which one, so that usage is listed as `grok-default` without a price.
- **Cost**:
  - Converted to USD using LiteLLM's public pricing table, updated once daily; pricing depends only on the model and uses each vendor's official rates, regardless of client or channel. Where LiteLLM has no official rate yet, the app falls back to official rates from models.dev that ship with it. Only when there is no official rate at all does it use a third-party hosted rate listed under the same name; anything still missing can be priced manually in Settings;
  - Models priced in tiers by input length use at most two tiers: when there are three or more, longer requests are still charged at the second tier, which slightly underestimates them;
  - DeepSeek is priced by its official peak and off-peak hours (off-peak is half price); Chinese public holidays are not treated separately, and third-party hosted rates get no off-peak discount;
  - Calculated at API rates, not your actual subscription cost.
- **Settings**: Position (including one-click 「居中对齐 / 回边居中」(Center align / Snap to edge center)), 「显示方式」(Display mode) and 「靠边时自动隐藏」(Auto-hide when docked), 「玻璃透明度」(Glass transparency), 「显示工具与排序」(Visible tools and order), model unit prices (on the 「模型价格」(Model prices) tab), 「开机自动启动」(Launch at startup), and 「检查更新」(Check for updates) with the 「自动检查更新」(Check for updates automatically) and 「发现新版本时提醒」(Notify me about new versions) switches (Windows and Apple Silicon macOS).

## Installation

Supports Windows 11 (64-bit) and macOS (Apple Silicon; for Intel Macs, use Option 3: Build from Source—untested). The macOS build is maintained and tested by [KitaHare](https://github.com/KitaHare); [weit0529](https://github.com/weit0529) has not tested on macOS. The Windows package is a zip file: unzip and run, no admin privileges required, and nothing is written to the registry (except when 「开机自动启动」(Launch at startup) is enabled).

Choose any of the three options below.

### Option 1: Let Your Agent Install It (Fastest)

Copy the prompt below to your AI coding assistant (such as Claude Code, Codex, or any agent that can run local commands) and it will install TokenDock for you. Windows and macOS use different prompts—pick the one for your OS.

**Windows**: The install directory is on line 2, defaulting to `%LOCALAPPDATA%\Programs\TokenDock` (your user-level Programs folder). To install elsewhere, edit line 2 before sending.

```text
Please install TokenDock (https://github.com/weit0529/token-dock) on this Windows computer.
Install directory: %LOCALAPPDATA%\Programs\TokenDock

Follow the steps below directly. Only stop and ask me if the checksum does not match or there is a problem with the install directory.
1. Create a new folder inside the system temp directory (%TEMP%) and download the package and checksum file into it:
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-win-x64.zip
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-win-x64.zip.sha256
2. Compute the SHA256 of the zip file and compare it (case-insensitively) with the hash at the start of the checksum file. If it does not match, delete the downloaded files and stop to tell me.
3. Check whether TokenDock.exe is running. If it is, ask me to quit it myself (right-click the floating bar or tray icon → 「退出 TokenDock」(Quit TokenDock)) and wait until I confirm before continuing; do not force-kill the process.
4. Extract the zip file into the install directory so that TokenDock.exe sits directly inside the install directory:
   - If the install directory does not exist, create it;
   - If it already contains TokenDock.exe (an older version), overwrite it directly;
   - If it contains other files without TokenDock.exe, stop and ask me first—do not delete or overwrite any files inside.
5. Create a shortcut named TokenDock in the current user's Start Menu folder (%APPDATA%\Microsoft\Windows\Start Menu\Programs) pointing to TokenDock.exe in the install directory.
6. Delete the files downloaded in step 1.
7. Install the Claude quota plugin (so TokenDock can display Claude's 5-hour and weekly quotas):
   - First look for a standalone CLI Claude Code: claude in PATH, or %USERPROFILE%\.local\bin\claude.exe, or %APPDATA%\npm\claude.cmd;
   - If not found, look for the Claude Code bundled with Claude Desktop: search for claude.exe inside <version>\ or <version>\<subfolder>\ under the folders below, and pick the highest version across all results (only inspect these folders—do not browse sibling files, which contain sessions and login data):
       %LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc\claude-code
       %LOCALAPPDATA%\Claude-Data\anthropicpbc.claude_fnn82j28hfe8t\claude-code
       %LOCALAPPDATA%\Claude-Data\claude-code
       %APPDATA%\Claude\claude-code
       %LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude-code
       %LOCALAPPDATA%\Packages\AnthropicPBC.Claude_fnn82j28hfe8t\LocalCache\Roaming\Claude\claude-code
   - Using the binary found, run: claude plugin install tokendock-quota --marketplace weit0529/token-dock --scope user
   - This command requires Claude Code 2.1.292 or newer (check with claude --version first); if it is too old, skip this step and tell me to upgrade first;
   - If neither is found, skip this step and tell me Claude Code was not found.
8. Launch TokenDock.exe from the install directory without waiting for it to exit.
9. Report back to me:
   - The full path where it was actually installed (expanded, without using %LOCALAPPDATA%);
   - Whether the Claude quota plugin was installed, and which Claude Code binary was used;
   - How to launch it in the future: TokenDock from the Start Menu, or double-clicking TokenDock.exe in the install folder;
   - How to uninstall it in the future: if 「开机自动启动」(Launch at startup) was enabled, turn it off in Settings first, quit TokenDock, and delete the install folder and the Start Menu shortcut; if the plugin was installed, run plugin uninstall tokendock-quota with the claude binary found in step 7; to also delete usage history, delete %USERPROFILE%\.token-dock.

Do not modify any files other than the temp folder, the install directory, the Start Menu shortcut, and the plugin installation performed by Claude Code itself in step 7. Do not use admin privileges, do not edit the registry, and do not enable launch at startup.
```

**macOS (Apple Silicon)**: The install directory is on line 2, defaulting to `/Applications`. To install elsewhere, edit line 2 before sending. This prompt has not yet been tested end-to-end on macOS.

```text
Please install TokenDock (https://github.com/weit0529/token-dock) on this Mac.
Install directory: /Applications

Follow the steps below directly. Only stop and ask me if the checksum does not match, there is a problem with the install directory, permissions are missing, or macOS blocks opening the app.
1. Check the architecture with uname -m. If it is not arm64 (Apple Silicon), stop and tell me: the prebuilt package only supports Apple Silicon, and Intel Macs must build from source. Also stop and tell me if macOS is older than 13.
2. Create a temporary folder with mktemp -d and download the package and checksum file into it:
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-mac-arm64.zip
   https://github.com/weit0529/token-dock/releases/latest/download/TokenDock-mac-arm64.zip.sha256
   If the download is unavailable (this release may not include a macOS package), stop and tell me.
3. Inside the temporary folder, run shasum -a 256 -c TokenDock-mac-arm64.zip.sha256. If it does not report OK, delete the downloaded files and stop to tell me.
4. Check whether TokenDock is running with pgrep -x TokenDock. If it is, ask me to quit it myself (choose 「退出 TokenDock」(Quit TokenDock) from the menu bar icon menu) and wait until I confirm before continuing; do not force-kill the process.
5. Unzip in the temporary folder using ditto -x -k, verify that TokenDock.app is produced, and install it to the install directory:
   - If TokenDock.app does not exist in the install directory, copy it there with ditto;
   - If TokenDock.app already exists, check CFBundleIdentifier in its Contents/Info.plist: if it is com.electron.tokendock (an older version), move the old app into the temporary folder first, then copy the new one; otherwise stop and ask me;
   - If you do not have write permission, stop and ask me—do not use sudo.
6. Open TokenDock.app from the install directory: open <install-dir>/TokenDock.app, then check if it started with pgrep -x TokenDock.
   - If it did not start, or macOS warns that the app is "damaged" or "cannot be verified": the package is not Apple-signed or notarized, so Gatekeeper blocks it. First check whether it has a quarantine flag using xattr -p com.apple.quarantine, report the result to me, and only after I approve, run xattr -dr com.apple.quarantine <install-dir>/TokenDock.app on this app alone, then open it again;
   - If it still fails to open, stop and tell me, and restore the old version you moved away. Do not disable Gatekeeper, do not change system security settings, and do not re-sign the app.
7. Once it launches successfully, delete the temporary folder (including the moved old version).
8. Install the Claude quota plugin (so TokenDock can display Claude's 5-hour and weekly quotas):
   - First look for a standalone CLI Claude Code: claude in PATH, or ~/.local/bin/claude, /opt/homebrew/bin/claude, /usr/local/bin/claude;
   - If not found, look for the Claude Code bundled with Claude Desktop: search for claude.app/Contents/MacOS/claude or claude inside <version>/ or <version>/<subfolder>/ under ~/Library/Application Support/Claude/claude-code, and pick the highest version (only inspect the claude-code folder—do not browse sibling files, which contain sessions and login data);
   - Using the binary found, run: claude plugin install tokendock-quota --marketplace weit0529/token-dock --scope user
   - This command requires Claude Code 2.1.292 or newer (check with claude --version first); if it is too old, skip this step and tell me to upgrade first;
   - If neither is found, skip this step and tell me Claude Code was not found.
9. Report back to me:
   - The full path where it was actually installed;
   - Whether macOS blocked opening it and whether the quarantine flag was removed;
   - Whether the Claude quota plugin was installed, and which Claude Code binary was used;
   - How to launch it in the future: open TokenDock from Applications or Spotlight;
   - How to uninstall it in the future: if 「开机自动启动」(Launch at startup) was enabled, turn it off in Settings first, quit TokenDock, and delete TokenDock.app; if the plugin was installed, run plugin uninstall tokendock-quota with the claude binary found in step 8; to also delete usage history, delete ~/.token-dock.

Do not modify any files other than the temporary folder, TokenDock.app in the install directory, and the plugin installation performed by Claude Code itself in step 8. Do not use admin privileges, do not enable launch at startup, and do not read the contents of ~/.token-dock.
```

### Option 2: Download and Unzip

**Windows**:

1. Open the [Releases page](https://github.com/weit0529/token-dock/releases/latest) and download `TokenDock-win-x64.zip`. If you want to verify the download integrity, also download `TokenDock-win-x64.zip.sha256`.
2. (Optional) Verify: open PowerShell in your download folder and run `Get-FileHash .\TokenDock-win-x64.zip -Algorithm SHA256`. Check that the result matches the hash at the start of the `.sha256` file (case-insensitive).
3. If upgrading from an older version, quit the running TokenDock first. Then right-click the zip → Extract All, and extract it to a permanent folder such as `D:\Apps\TokenDock`. Do not double-click to run directly from inside the zip archive.
4. Double-click the extracted `TokenDock.exe`. If Windows shows "Windows protected your PC", click "More info" → "Run anyway". The floating bar will then appear on the right edge of your screen.
5. If you use Claude Code, install the [Claude Quota Plugin](#claude-quota-plugin) as well: click the tray icon to open Settings (on macOS, choose 「设置…」(Settings…) from the menu bar icon menu), then click 「安装」(Install) on the 「Claude 额度插件」(Claude quota plugin) row.

**macOS (Apple Silicon)**: The package is not Apple-signed or notarized, so macOS will block it on first launch until you allow it once in Terminal. The steps below were provided by KitaHare and have not yet been tested end-to-end starting from a fresh download.

1. Download `TokenDock-mac-arm64.zip` and `TokenDock-mac-arm64.zip.sha256` from the [Releases page](https://github.com/weit0529/token-dock/releases/latest) into the same folder.
2. Open Terminal in that folder and verify the file: `shasum -a 256 -c TokenDock-mac-arm64.zip.sha256`. Continue only if it shows `OK`.
3. If upgrading from an older version, quit the running TokenDock first. Unzip and drag `TokenDock.app` into Applications (`/Applications`).
4. Run `xattr -dr com.apple.quarantine /Applications/TokenDock.app` once in Terminal, then open TokenDock. This command removes the system download quarantine flag for TokenDock only.

### Option 3: Install from CLI (Build from Source)

Best for building it yourself or modifying the code. Requires [Git](https://git-scm.com) and [Node.js](https://nodejs.org) 24.

1. Open PowerShell (or Terminal on macOS), navigate to the folder where you want the source code, and run the four commands below. `npm install` downloads Electron (around 100 MB).

   ```powershell
   git clone https://github.com/weit0529/token-dock.git
   cd token-dock
   npm install
   npm run package
   ```

2. The built app is output to `release\TokenDock-win32-x64\` (Windows) or `release/TokenDock-darwin-<arch>/TokenDock.app` (macOS). You can leave the folder or `.app` in place or move it elsewhere (on macOS, you can drag it into `/Applications`).
3. On Windows, double-click `TokenDock.exe` inside; on macOS, open `TokenDock.app`. The floating bar will appear on the right edge of your screen.
4. If you use Claude Code, install the [Claude Quota Plugin](#claude-quota-plugin): click 「安装」(Install) in Settings, or run `claude plugin install tokendock-quota --marketplace weit0529/token-dock` directly.
5. Before packaging again later, quit any TokenDock running from this folder; otherwise locked files will cause packaging to fail.

### Troubleshooting Installation

- **Checksum mismatch**: Do not unzip or run the file. Download it again and re-verify; if it still does not match, please report it in the repository's [Issues](https://github.com/weit0529/token-dock/issues).
- **Windows shows "Windows protected your PC"**: `TokenDock.exe` is unsigned, so Windows prompts on first launch. Once you have confirmed the package came from this repository's Releases and its checksum matches, click "More info" → "Run anyway".
- **File in use / cannot overwrite**: An older TokenDock instance is still running. Right-click the floating bar or the tray icon (it may be tucked under `^` at the bottom-right of the taskbar) → 「退出 TokenDock」(Quit TokenDock), then try again.
- **Claude's quota never shows up**:
  1. Check in Settings whether 「Claude 额度插件」(Claude quota plugin) is installed;
  2. If it is installed, get one reply in a newly opened Claude Code session;
  3. Older versions of Claude Code will not run the plugin—upgrade first (see minimum versions under [Claude Quota Plugin](#claude-quota-plugin));
  4. If you sign in to Claude Code with an API key (instead of a Pro, Max, or similar subscription), Claude Code itself has no quota data to report, so it cannot be displayed.

## Getting Started

- **Open the dashboard**: Click the chart button on the floating bar, or right-click the floating bar / tray icon → 「打开仪表盘」(Open Dashboard). The dashboard remembers your last tab, per-tab grouping, metric, time range, and custom date ranges automatically (except Trends legend filters)—click 「还原默认」(Reset to default) in the header to restore defaults. On the 「趋势」(Trends) and 「百分比」(Share) tabs, choose 「自定义」(Custom) to inspect Last 3 days, Yesterday, This week, This month, or any custom date range (up to 3,660 days).
- **Move the floating bar**: Press and drag anywhere on the floating bar (including on buttons)—short clicks on buttons work normally and releasing a drag will not trigger a click. You can drag it across multiple displays; dragging near any display edge previews the snapped shape and snaps on release, while dropping in the middle of a screen leaves it floating there. If it is off-center along an edge, click 「居中对齐」(Center align) next to 「位置」(Position) in Settings, or from the floating bar right-click menu or tray / menu bar menu, to center it on that edge of its current display; when floating freely, click 「回边居中」(Snap to edge center) to snap back to the center of an edge on its current display, and 「屏幕右侧 / 屏幕顶部」(Right / Top edge) also act on the current display (falling back to the primary display if a secondary display is disconnected). When 「停靠屏幕边缘」(Dock to screen edge) is selected, dragging is disabled and the center button is not shown.
- **Settings**: On Windows, single-click the tray icon; on macOS, choose 「设置…」(Settings…) from the menu bar icon menu; or right-click the floating bar → 「设置…」(Settings…). Here you can adjust position (including one-click 「居中对齐 / 回边居中」(Center align / Snap to edge center)), 「显示方式」(Display mode) and 「靠边时自动隐藏」(Auto-hide when docked), 「玻璃透明度」(Glass transparency), 「显示工具与排序」(Visible tools and order), model unit prices (on the 「模型价格」(Model prices) tab), and 「开机自动启动」(Launch at startup).
- **Claude Quota Plugin** (needed if you use Claude Code): Click 「安装」(Install) on the 「Claude 额度插件」(Claude quota plugin) row in Settings, then receive one reply in a new Claude Code session to start seeing Claude's 5-hour and weekly quotas. See [Claude Quota Plugin](#claude-quota-plugin) below for what it does, other installation methods, version requirements, and uninstalling.
- **DeepSeek balance** (optional): On Windows, search the Start Menu for "Edit environment variables for your account" and add a user variable `DEEPSEEK_API_KEY`; on macOS, save your key to `~/.token-dock/deepseek.key` and run `chmod 600 ~/.token-dock/deepseek.key` (or set the environment variable `DEEPSEEK_API_KEY`). After saving the Windows environment variable or the macOS key file, click the 「立即刷新」(Refresh now) button on the floating bar—no restart of TokenDock required. If you use the environment variable on macOS, restart TokenDock from a terminal where the variable is set for it to take effect. If none of these is set but DSH is installed, the `DEEPSEEK_API_KEY` in DSH's credentials file is used. If you do not use DeepSeek, you can hide it in Settings (when hidden, neither the credentials file is read nor the balance queried).
- **Quit**: Right-click the floating bar or the tray icon (it may be tucked under `^` at the bottom-right of the taskbar) → 「退出 TokenDock」(Quit TokenDock).

### Claude Quota Plugin

Claude Code does not write 5-hour and weekly quotas to local files. TokenDock includes a Claude Code plugin, `tokendock-quota`, to bridge this:

- **What it does**: After each Claude Code reply, the plugin writes the quota data Claude Code already received into `%USERPROFILE%\.token-dock\claude-quota\`, which TokenDock then reads;
- **What it does not do**: Makes no network requests, reads no conversations, and reads no login credentials. Source code is in [`claude-plugin/`](claude-plugin);
- **Where it takes effect**: The standalone CLI and Claude Desktop's built-in Claude Code share `~/.claude`, so installing once covers both; the VS Code extension's chat panel also supports running plugins of this type (see the [official docs](https://code.claude.com/docs/en/plugins/mods/overview#where-mods-run)). WSL sessions in Claude Desktop do not run plugins, and SSH sessions do not run plugins installed only locally. The above is based on official Claude Code documentation; what has been tested in practice is Claude Desktop's built-in Claude Code on Windows;
- **Version requirements** (Claude Code version):
  - To run the plugin: CLI 2.1.287 or newer; Claude Desktop built-in 2.1.286 or newer;
  - To install the plugin: installing from TokenDock or running `claude plugin install …` in a terminal requires 2.1.292 or newer (TokenDock will prompt you to upgrade if yours is too old); running `/plugin install …` inside a Claude Code session requires 2.1.275 or newer.

Choose any of the three installation methods:

1. **Install inside TokenDock**: Click the tray icon to open Settings (on macOS, choose 「设置…」(Settings…) from the menu bar icon menu), then click 「安装」(Install) on the 「Claude 额度插件」(Claude quota plugin) row. TokenDock looks for a standalone CLI Claude Code first, falls back to Claude Desktop's built-in one, and has it download the plugin from GitHub.
2. **Install inside CLI Claude Code**: Enter the line below in Claude Code, press `y` to add the plugin marketplace, and choose user scope:

   ```text
   /plugin install tokendock-quota --marketplace weit0529/token-dock
   ```

   You can also run `claude plugin install tokendock-quota --marketplace weit0529/token-dock` directly in your terminal.
3. **Install inside Claude Desktop**: Click `+` next to the input box → Plugins → add a plugin marketplace, enter `weit0529/token-dock`, then add `tokendock-quota`.

Once installed, get one reply in a newly opened Claude Code session and TokenDock will display Claude's quota.

To uninstall the plugin:
- **If you have the CLI installed**: Run `claude plugin uninstall tokendock-quota`.
- **If you only have Claude Desktop**: Click `+` next to the input box → Plugins, and remove `tokendock-quota` in plugin management. You can also run the same command using Desktop's built-in Claude Code—its `claude.exe` is in one of the `claude-code` folders listed in step 7 of Option 1:

  ```powershell
  & "<full path to claude.exe above>" plugin uninstall tokendock-quota
  ```

## Updating

### How to Update

**Windows (v0.4.0+)**:

1. Open Settings (single-click the tray icon, or right-click the floating bar → 「设置…」(Settings…)). Your current version is shown at the bottom of the 「常规」(General) tab.
2. Click 「检查更新」(Check for updates). Starting with v0.7.1, TokenDock also checks the latest stable version number on GitHub by default (including after upgrading from older versions) about 30 seconds after startup and every 24 hours while it is running (**it only checks the version number and never downloads on its own**). When a new version is found, a small dot appears on the floating bar's gear button, a 「发现新版本 x.y.z…」(New version x.y.z available…) item appears at the top of both the tray menu and the floating bar's right-click menu, the 「更新」(Updates) section in Settings shows the new version with 「立即更新」(Update now), and a notification card pops up next to the floating bar with 「立即更新」(Update now), 「跳过此版本」(Skip this version) (which can be undone via 「恢复提醒」(Restore reminder) in Settings and does not affect manual 「检查更新」), and 「稍后」(Later). To stop automatic checks, turn off 「自动检查更新」(Check for updates automatically) at the bottom of the 「常规」(General) tab; it will then only connect when you click 「检查更新」(Check for updates). To keep the checks but skip the card, turn off 「发现新版本时提醒」(Notify me about new versions).
3. When a newer stable release is available on GitHub, TokenDock automatically downloads it, verifies the `.sha256` checksum, extracts it, then quits, swaps in the new version, and relaunches. You can click 「取消」(Cancel) at any time during download or extraction; closing the Settings window will not interrupt it.
4. The app path stays the same, so 「开机自动启动」(Launch at startup) continues to work if enabled; usage history and settings in `%USERPROFILE%\.token-dock` are untouched.

Things to keep in mind:

- **v0.4.0 requires one manual install**: If you are on v0.3.1 or earlier, install v0.4.0 once using Option 1 or Option 2 above; subsequent releases can use one-click updates.
- **Dedicated, writable folder with free space**: One-click updating replaces the entire app folder, so keep TokenDock in its own dedicated folder (such as `D:\Apps\TokenDock` or `%LOCALAPPDATA%\Programs\TokenDock`). Do not extract it directly into a drive root, user home folder, Desktop, Downloads, Documents, `Program Files`, `Windows`, or a temp folder, and do not store your own files inside the app folder. Both the app folder and its parent directory must be writable, and the drive needs at least 4× the package size (minimum 650 MB) of free space. If any requirement is not met, TokenDock explains why and leaves the app folder untouched.
- **Automatic rollback on failure**: If the network drops, checksum verification fails, a file is locked, or antivirus blocks it, TokenDock shows the reason along with an 「打开下载页面」(Open download page) button so you can download manually from GitHub. If the new version fails to start, it automatically restores the previous version and opens Settings to explain why.

**macOS (Apple Silicon, v0.4.1+)**:

1. Choose 「设置…」(Settings…) from the menu bar icon menu (or right-click the floating bar → 「设置…」(Settings…)), and click 「检查更新」(Check for updates) at the bottom of the 「常规」(General) tab. Automatic checks and notifications work the same as on Windows (the item appears at the top of the menu bar menu instead of the tray menu), and can be turned off in Settings the same way.
2. When a newer stable release is available, TokenDock downloads `TokenDock-mac-arm64.zip`, verifies its `.sha256` checksum, extracts it with the system's `ditto`, and checks the `.app` directory layout, symlinks, and bundle ID and version in `Info.plist` (the package is unsigned, so no signature check is performed). It then quits, replaces `TokenDock.app`, and relaunches automatically. Usage history and settings in `~/.token-dock` are untouched.
3. Requirements: `TokenDock.app` must live in a directory writable by the current user (such as `/Applications`), not in a randomized App Translocation path or read-only disk image, with at least 4× the package size (minimum 650 MB) of free space on the drive; do not mix other files into the top level of `TokenDock.app`.
4. macOS v0.4.0 and earlier do not have this feature: install v0.4.1 or newer once using Option 1 or Option 2 above to enable one-click updates going forward.
5. Intel Macs do not support in-app updates (the 「更新」(Updates) section is hidden in Settings and automatic update checks do not run); please build from source using [Option 3](#option-3-install-from-cli-build-from-source).

### Rolling Back Manually if an Update Fails

TokenDock automatically rolls back to the previous version if the new one fails to start. Only if power is lost or the machine crashes at the exact moment folders are being swapped could the original app folder go missing or fail to open while the backup remains. If that happens, follow these steps:

**Windows**:

1. Check Task Manager to make sure no `TokenDock.exe` process is running; if there is, end it first.
2. Open the **parent directory of the app folder** (for example, if it was in `D:\Apps\TokenDock`, open `D:\Apps`).
3. Find the folder starting with `.tokendock-update-backup-` (followed by 12 alphanumeric characters) and open it to confirm `TokenDock.exe` is inside.
4. If the original `TokenDock` folder is still there but will not open or is missing files, move it aside or delete it first.
5. Rename `.tokendock-update-backup-…` back to the original app folder name (for example `TokenDock`), then double-click `TokenDock.exe` inside.
6. Any `.tokendock-update-work-…` folder alongside it can be deleted; otherwise TokenDock will clean up any older than 10 minutes on its next launch.

**macOS**:

1. Check Activity Monitor to make sure no `TokenDock` process is running; if there is, quit it first.
2. Open the parent folder containing `TokenDock.app` (for example `/Applications`) and press `Command + Shift + .` to show hidden files.
3. Find the folder starting with `.tokendock-update-backup-` (followed by 12 alphanumeric characters), move the broken `TokenDock.app` aside, and rename that backup folder to `TokenDock.app` to open it again.
4. Any `.tokendock-update-work-…` folder alongside it can be deleted, or left for automatic cleanup on the next launch.

Usage history and settings in `%USERPROFILE%\.token-dock` (`~/.token-dock` on macOS) are unaffected. If no backup folder exists either, re-download from the [Releases page](https://github.com/weit0529/token-dock/releases/latest).

## Uninstalling

1. If 「开机自动启动」(Launch at startup) was enabled, turn it off in Settings first.
2. Quit TokenDock.
3. Delete the install folder (`/Applications/TokenDock.app` on macOS). If installed via Option 1 on Windows, also delete the TokenDock shortcut in the Start Menu (`%APPDATA%\Microsoft\Windows\Start Menu\Programs`, or search TokenDock in the Start Menu and right-click → Open file location).
4. If you installed the Claude quota plugin, uninstall it using the instructions at the end of [Claude Quota Plugin](#claude-quota-plugin).
5. To also wipe usage history, settings, logs, and quota files written by the plugin, delete `%USERPROFILE%\.token-dock` (`~/.token-dock` on macOS).

## Local Data Read

TokenDock only reads the files below and never modifies them. In the table, `~` refers to your user folder `%USERPROFILE%`, such as `C:\Users\<your-username>`.

| Source | What is read |
|---|---|
| Claude Code session logs `~/.claude/projects/**/*.jsonl` | Model name and token counts per reply, session title |
| Codex session logs `~/.codex/sessions`, `~/.codex/archived_sessions` (including `.jsonl.zst` compressed by newer Codex versions) | Token counts, 5-hour and weekly quotas, plan name |
| Codex session titles `~/.codex/session_index.jsonl` | Titles |
| Antigravity conversation DBs `~/.gemini/antigravity/conversations/*.db`, `~/.gemini/antigravity-acp/conversations/*.db`, `~/.gemini/antigravity-cli/conversations/*.db` | Only token counts and model names; conversation content is not read |
| Antigravity summaries DB `~/.gemini/antigravity/conversation_summaries.db` | Only conversation ID, title, status, and parent conversation columns; previews, summaries, and full-text search tables are not read |
| Zed conversation DB `threads.db`: Windows `%LOCALAPPDATA%\Zed\threads\threads.db`, macOS `~/Library/Application Support/Zed/threads/threads.db`, Linux `$XDG_DATA_HOME/zed/threads/threads.db` (defaults to `~/.local/share/zed/threads/threads.db`) | Each thread's title, plus model name, channel, and token counts (extracted after decompressing thread data in memory); conversation content is not stored |
| DSH (DeepSeek Harness) session logs `~/.dsh/sessions/**/session*.jsonl.zstd` | Model name, channel, time, and token counts for each reply, plus session title and context limit; conversation content is not stored |
| DSH credentials file `~/.dsh/.credentials.yaml` (optional) | Read only when DeepSeek is shown in Settings and no DeepSeek key is set; only `DEEPSEEK_API_KEY` under `refs` is used, to check the balance, in memory only—never stored or logged |
| Grok Build CLI `~/.grok/agent-host/sessions/*/usage.json` and `meta.json` | Model name, time, and token counts per turn, plus session title |
| Grok Build desktop `~/.grok/agent-host-daemon/daemon.log` and `sessions/*/meta.json` | Model name, time, token counts, and context limit per request, plus session title. This is its debug log, so it may become unreadable after a Grok update |
| `~/.claude.json` | Text match on the single plan field (`organizationType`) only |
| `~/.token-dock/claude-quota/claude-*.json` | Claude's 5-hour and weekly quotas, written by the [Claude Quota Plugin](#claude-quota-plugin). Missing files only affect Claude's quota—not its token, cost, or session stats |
| `~/.gemini/antigravity/daemon` | Local Antigravity service port and access token, used in memory only—never stored or logged |
| `~/.token-dock/deepseek.key` (macOS only, optional) | DeepSeek API key (must be a regular file owned by the current user with `0600` permissions), used in memory only—never stored or logged |

- The data directories for Claude Code, Codex, DSH, and Grok Build can be overridden with the environment variables `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `DSH_HOME`, and `GROK_HOME`, respectively.
- Antigravity's conversation database format is not a public interface, and token field meanings are inferred. Future Antigravity updates may break reading.

## Network Connections

| Destination | Purpose |
|---|---|
| `api.deepseek.com` | Checks DeepSeek balance (skipped—and DSH's credentials file is not read—when DeepSeek is hidden in Settings). Reads the key from `DEEPSEEK_API_KEY` on Windows, or from `DEEPSEEK_API_KEY` / `~/.token-dock/deepseek.key` (with `0600` permissions) on macOS, falling back to DSH's `~/.dsh/.credentials.yaml`; in memory only; skipped if none is set |
| `raw.githubusercontent.com` (LiteLLM pricing table) | Downloaded once daily; download-only, sends no local data |
| `api.github.com`, `github.com`, and GitHub release asset hosts (restricted to this repo `weit0529/token-dock`) | **By default, checks the latest stable version number about 30 seconds after startup and every 24 hours while running** (after you turn off 「自动检查更新」(Check for updates automatically) in Settings, only when you click 「检查更新」(Check for updates)). Downloads the platform package and `.sha256` file only when you click 「立即更新」(Update now) or 「检查更新」(Check for updates); uses the system proxy. Download redirects are restricted to 4 fixed HTTPS asset domains: `release-assets.githubusercontent.com`, `objects.githubusercontent.com`, `objects-origin.githubusercontent.com`, and `github-releases.githubusercontent.com` |
| `127.0.0.1` (localhost, never leaves your machine) | Queries the local Antigravity service for Gemini's quota and plan name |

- **Two additional actions during update checks**: Clicking 「打开下载页面」(Open download page) after a failure or cancellation only opens the fixed URL `https://github.com/weit0529/token-dock/releases/latest` in your default browser. When swapping the app directory, Windows launches the built-in PowerShell to run the replacement script, and macOS calls the built-in `ditto` to extract and `/bin/sh` to run the replacement script (swap bundle, relaunch, or roll back on failure).
- **Reset cards**: The Codex reset card count is queried by launching `codex app-server` bundled with your local Codex app. Authentication and networking are handled entirely by Codex itself (which connects to OpenAI); TokenDock does not read Codex's login files.
- **Grok quota**: Once Grok is shown, TokenDock runs `grok usage --json` from your local Grok Build every 15 minutes. Authentication and networking are handled entirely by Grok Build itself (which connects to xAI); TokenDock does not read its login file.
- **Claude Quota Plugin**:
  - When you open Settings, TokenDock runs your local Claude Code's `claude plugin list` once to check if the plugin is installed;
  - Only when you click 「安装」(Install) does it run `claude plugin install`, letting Claude Code itself download the plugin from GitHub. TokenDock makes no request of its own;
  - Once installed, the plugin makes no network requests either.
- **Network scan**: TokenDock connects nowhere else. Requests are only allowed to the fixed destinations listed above; the network scan in `npm run check` verifies that no other URLs appear in the source code or built UI, and that code opening browsers or spawning external processes exists only in the permitted locations.

## Privacy

- No accounts or email addresses are displayed in the UI.
- Claude, Codex, and Grok login tokens are never read.
- Session titles are sanitized before being stored: email addresses, account IDs, token-like long strings, and user home paths are stripped, and titles are truncated to at most 48 characters.
- Data is stored in `%USERPROFILE%\.token-dock` (usage database, settings, logs, cached pricing table, and update-check record). You can relocate it via the `TOKENDOCK_DATA_DIR` environment variable.

## Development

```powershell
npm run dev        # Development mode
npm run check      # Typecheck, tests, build, network scan, privacy scan (requires Python 3; verification scripts for compressed Codex .jsonl.zst logs, Zed thread DB, and DSH logs require 3.14+)
npm run package    # Package into release/TokenDock-win32-x64/TokenDock.exe (Windows) or release/TokenDock-darwin-<arch>/TokenDock.app (macOS)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-release-zip.ps1   # Windows: build release zip and checksum file
bash scripts/make-release-zip-mac.sh                                               # macOS: build release zip and checksum file
claude plugin validate .           # Validate the Claude quota plugin and marketplace manifest
claude plugin test claude-plugin   # Run the Claude quota plugin's own tests
```

## Third-Party Attributions

- **Provider logos**: From [Lobe Icons](https://github.com/lobehub/lobe-icons) (MIT); license text at `src/renderer/src/assets/logos/LICENSE.md`.
- **Model pricing**: From [LiteLLM](https://github.com/BerriAI/litellm)'s public pricing table (MIT). The repository includes a snapshot at `src/core/pricing/bundled-prices.json`, updated daily when online. Official rates missing from LiteLLM come from [models.dev](https://github.com/anomalyco/models.dev) (MIT) in `src/core/pricing/extra-prices.json`, refreshed before each release; the app never contacts models.dev at runtime.
- **UI icons**: [Lucide](https://lucide.dev) (ISC).
- **Electron and Chromium in the release package**: License texts are included in the package as `LICENSE` and `LICENSES.chromium.html`.

## Contributors

**Authors** (co-authors):

- [weit0529](https://github.com/weit0529): Initial version and Windows build; requirements, round-by-round design decisions, and acceptance testing.
- [KitaHare](https://github.com/KitaHare): macOS adaptation and fixes, testing, and hardware verification.

**AI collaboration**:

1. [Claude](https://github.com/claude) (Anthropic, in Claude Code): Requirements analysis, proposals and design mockups, UI implementation, interface design, change reviews, testing, merging, and releases.
2. [GPT](https://github.com/codex) (OpenAI, in Codex): Backend code such as the data core, PR reviews, and privacy audits.
3. [Gemini](https://github.com/gemini-code-assist) (Google, in Google Antigravity): Independent second proposals, UX and copy reviews of design mockups, and verification of test results.

## License

[MIT](LICENSE). The license text included in the release package is `TokenDock-LICENSE.txt`.

## Contributing

TokenDock is actively improved and iterated on. If you run into an issue, have an idea, or want to add a feature, feel free to open an [Issue](https://github.com/weit0529/token-dock/issues) or [PR](https://github.com/weit0529/token-dock/pulls).

Before submitting a PR, please search existing [Pull requests](https://github.com/weit0529/token-dock/pulls?q=is%3Apr)—including closed ones—to see if someone has already proposed a similar change.

PRs automatically run checks and packaging self-tests on GitHub's Windows and macOS runners. External PRs wait for an author to review and approve before CI starts running.
