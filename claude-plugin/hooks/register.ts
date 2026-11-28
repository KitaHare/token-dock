import type { EngineInterface, Register } from 'claude-code'

// TokenDock 的 Claude 额度插件（issue #1）：把 Claude Code 自己收到的 5 小时、周额度写到本机文件，给 TokenDock 读。
// 只用 session.measure 推来的数字：不发任何请求，不读对话、不读登录信息。
// 外装的命令行版和 Claude 桌面版内置的 Claude Code 都会加载它（两者共用 ~/.claude）。

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Saved = { percentUsed: number; resetsAt?: string; seenAt: string }

// 这个会话读到过的窗口。每个会话只写自己的文件，由 TokenDock 合并：
// 多个会话写同一个文件，较旧的数字会盖掉较新的
const windows: Record<string, Saved> = {}

async function save($: EngineInterface, limits: readonly Limit[]): Promise<void> {
  // 用 API Key（不是订阅）时没有额度窗口；spend_limit 是网关自己的估算，不记
  const shown = limits.filter(l => l.kind === 'five_hour' || l.kind === 'seven_day')
  if (shown.length === 0) return
  // 写用户目录，不写 AppData：Claude 桌面版是打包应用，写进 AppData 的文件可能被系统重定向，TokenDock 看不到
  const home = await $.env.get('USERPROFILE')
  if (!home) return
  const seenAt = new Date().toISOString()
  for (const l of shown) windows[l.kind] = { percentUsed: l.percentUsed, resetsAt: l.resetsAt, seenAt }
  // 文件格式和旧的 quota-widget 插件一样，TokenDock 两个目录都读
  await $.fs.write(`${home}\\.token-dock\\claude-quota\\claude-${await $.session.id()}.json`, JSON.stringify({ schema: 1, windows }))
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    await save($, e.rateLimits).catch(() => {})
    return next(e)
  })
}
