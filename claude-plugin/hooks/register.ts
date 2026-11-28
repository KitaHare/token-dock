import type { EngineInterface, Register } from 'claude-code'

// TokenDock 的 Claude 额度插件（issue #1）：把 Claude Code 自己收到的 5 小时、周额度写到本机文件，给 TokenDock 读。
// 只用 session.measure 推来的数字：不发任何请求，不读对话、不读登录信息。
// 外装的命令行版和 Claude 桌面版内置的 Claude Code 都会加载它（两者共用 ~/.claude）。

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Saved = { percentUsed: number; resetsAt?: string; seenAt: string }
type Windows = Record<string, Saved>

const KINDS = ['five_hour', 'seven_day']

// 每个会话一份，按会话 id 分开：同一个进程里可能先后跑几个会话，不能共用（审查第 1 轮第 6 条）。
// 每个会话只写自己的文件，由 TokenDock 合并；多个会话写同一个文件，较旧的数字会盖掉较新的
const bySession = new Map<string, Windows>()

function savedWindow(value: unknown): Saved | null {
  const v = value as Partial<Saved> | null
  if (!v || typeof v !== 'object' || typeof v.percentUsed !== 'number' || typeof v.seenAt !== 'string') return null
  if (v.resetsAt !== undefined && typeof v.resetsAt !== 'string') return null
  return { percentUsed: v.percentUsed, resetsAt: v.resetsAt, seenAt: v.seenAt }
}

// 这个会话以前写过的窗口：Claude Code 重启后恢复旧会话时，内存是空的，要先接上文件里的，
// 免得第一条只带 5 小时的读数把周额度冲掉（审查第 1 轮第 6 条）
async function load($: EngineInterface, file: string): Promise<Windows> {
  try {
    const data = JSON.parse(String(await $.fs.read(file))) as { windows?: Record<string, unknown> } | null
    const out: Windows = {}
    for (const kind of KINDS) {
      const saved = savedWindow(data?.windows?.[kind])
      if (saved) out[kind] = saved
    }
    return out
  } catch {
    return {} // 还没写过，或者文件坏了
  }
}

async function save($: EngineInterface, limits: readonly Limit[]): Promise<void> {
  // 用 API Key（不是订阅）时没有额度窗口；spend_limit 是网关自己的估算，不记
  const shown = limits.filter(l => KINDS.includes(l.kind))
  if (shown.length === 0) return
  // 写用户目录，不写 AppData：Claude 桌面版是打包应用，写进 AppData 的文件可能被系统重定向，TokenDock 看不到
  const home = await $.env.get('USERPROFILE')
  if (!home) return
  const id = await $.session.id()
  const file = `${home}\\.token-dock\\claude-quota\\claude-${id}.json`
  let windows = bySession.get(id)
  if (!windows) {
    windows = await load($, file)
    bySession.set(id, windows)
  }
  const now = new Date().toISOString()
  let changed = false
  for (const l of shown) {
    const old = windows[l.kind]
    // 数和重置时间都没变（比如只是上下文变了的事件），保留原来看到它的时间，
    // 免得这个旧数字在 TokenDock 那里显得比别的会话刚读到的新数字还新（审查第 1 轮第 7 条）
    if (old && old.percentUsed === l.percentUsed && old.resetsAt === l.resetsAt) continue
    windows[l.kind] = { percentUsed: l.percentUsed, resetsAt: l.resetsAt, seenAt: now }
    changed = true
  }
  if (!changed) return
  // 文件格式和旧的 quota-widget 插件一样，TokenDock 两个目录都读
  await $.fs.write(file, JSON.stringify({ schema: 1, windows }))
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    await save($, e.rateLimits).catch(() => {})
    return next(e)
  })
}
