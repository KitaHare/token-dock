import type { EngineInterface, Register } from 'claude-code'

// TokenDock 的 Claude 额度插件（issue #1）：把 Claude Code 自己收到的 5 小时、周额度写到本机文件，给 TokenDock 读。
// 只用 session.measure 推来的数字：不发任何请求，不读对话、不读登录信息。
// 外装的命令行版和 Claude 桌面版内置的 Claude Code 都会加载它（两者共用 ~/.claude）。

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Saved = { percentUsed: number; resetsAt?: string; seenAt: string }
type Windows = Record<string, Saved>
// observed：这个会话现在知道的读数；written：上次成功写进文件的内容，两者不一样就要（再）写；
// loaded：有没有接上过文件里原来的读数。没接上之前 observed 只有这次运行收到的，先记着、不写
type SessionState = { observed: Windows; written: string; loaded: boolean }

const KINDS = ['five_hour', 'seven_day']

// 每个会话一份，按会话 id 分开：同一个进程里可能先后跑几个会话，不能共用（审查第 1 轮第 6 条）。
// 每个会话只写自己的文件，由 TokenDock 合并；多个会话写同一个文件，较旧的数字会盖掉较新的
const bySession = new Map<string, SessionState>()

function savedWindow(value: unknown): Saved | null {
  const v = value as Partial<Saved> | null
  if (!v || typeof v !== 'object' || typeof v.percentUsed !== 'number' || typeof v.seenAt !== 'string') return null
  if (v.resetsAt !== undefined && typeof v.resetsAt !== 'string') return null
  return { percentUsed: v.percentUsed, resetsAt: v.resetsAt, seenAt: v.seenAt }
}

// 这个会话以前写过的窗口：Claude Code 重启后恢复旧会话时，内存是空的，要先接上文件里的，
// 免得第一条只带 5 小时的读数把周额度冲掉（审查第 1 轮第 6 条）。
// 返回 null：文件在、但这次读不了（比如正被占用）。这次先不写，下次再试，
// 不能当成空的，不然会把文件里的读数盖掉（审查第 2 轮第 3 条）
async function load($: EngineInterface, file: string): Promise<Windows | null> {
  if (!(await $.fs.exists(file))) return {}
  let text: string
  try {
    text = String(await $.fs.read(file))
  } catch {
    return null
  }
  const out: Windows = {}
  try {
    const data = JSON.parse(text) as { windows?: Record<string, unknown> } | null
    for (const kind of KINDS) {
      const saved = savedWindow(data?.windows?.[kind])
      if (saved) out[kind] = saved
    }
  } catch {
    // 文件坏了：当成空的，下面会用新读数重写
  }
  return out
}

async function save($: EngineInterface, limits: readonly Limit[], changed: readonly string[]): Promise<void> {
  // 用 API Key（不是订阅）时没有额度窗口；spend_limit 是网关自己的估算，不记
  const shown = limits.filter(l => KINDS.includes(l.kind))
  if (shown.length === 0) return
  // 写用户目录，不写 AppData：Claude 桌面版是打包应用，写进 AppData 的文件可能被系统重定向，TokenDock 看不到；macOS 读 HOME
  const winHome = await $.env.get('USERPROFILE')
  const home = winHome || (await $.env.get('HOME'))
  if (!home) return
  const sep = winHome ? '\\' : '/'
  const id = await $.session.id()
  const file = `${home.replace(/[\\/]+$/, '')}${sep}.token-dock${sep}claude-quota${sep}claude-${id}.json`
  let state = bySession.get(id)
  if (!state) {
    state = { observed: {}, written: '', loaded: false }
    bySession.set(id, state)
  }
  // 事件标了额度有变化：说明这次运行里刚收到一次回复报来的读数（Claude Code 在拿到第一次读数之前不给额度），
  // 哪怕和以前的数一样，也是现在看到的，要刷新时间（审查第 2 轮第 4 条：5 小时额度是滚动的，会降回到以前的数）
  const fresh = changed.includes('rateLimits')
  const observe = (windows: Windows, now: string) => {
    for (const l of shown) {
      const old = windows[l.kind]
      // 没标额度变化、数和重置时间也都没变（比如只是上下文变了）：保留原来看到它的时间，
      // 免得这个旧数字在 TokenDock 那里显得比别的会话刚读到的新数字还新（审查第 1 轮第 7 条）
      if (!fresh && old && old.percentUsed === l.percentUsed && old.resetsAt === l.resetsAt) continue
      windows[l.kind] = { percentUsed: l.percentUsed, resetsAt: l.resetsAt, seenAt: now }
    }
  }
  const now = new Date().toISOString()
  if (!state.loaded) {
    const fromFile = await load($, file)
    if (fromFile) {
      // 文件里原来的读数垫底，这次运行已经记下的（可能是上次读不了文件时收到的）盖在上面，各带自己的时间
      const pending = state.observed
      state.observed = { ...fromFile, ...pending }
      state.written = JSON.stringify(fromFile)
      state.loaded = true
    } else if (fresh) {
      // 文件在但这次读不了：这次的读数和看到它的时间先记着，等文件能读了再合并（审查第 2 轮复审）。
      // 先不写，免得把文件里别的窗口冲掉
      observe(state.observed, now)
      return
    } else return
  }
  observe(state.observed, now)
  const text = JSON.stringify(state.observed)
  if (text === state.written) return
  // 写失败会抛出去，written 不变，下次事件带着原来的时间再写（审查第 2 轮第 3 条）
  await $.fs.write(file, JSON.stringify({ schema: 1, windows: state.observed }))
  state.written = text
}

export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    await save($, e.rateLimits, e.changed).catch(() => {})
    return next(e)
  })
}
