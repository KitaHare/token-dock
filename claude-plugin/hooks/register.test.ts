import { expect, test } from 'claude-code/testing'

// 跑法：claude plugin test claude-plugin（在仓库根目录）
const WIN = typeof process !== 'undefined' && process.platform === 'win32'
const HOME = WIN ? 'C:\\Users\\me' : '/Users/me'
const DIR = WIN ? `${HOME}\\.token-dock\\claude-quota\\` : `${HOME}/.token-dock/claude-quota/`
const CONTEXT = { window: 1000000 }

// 假的引擎：会话 id 可以换；文件放在 files 里（可以预先放东西，模拟 Claude Code 重启前留下的文件）；
// failReads / failWrites 是接下来要失败几次读、写（模拟文件正被占用）
function engine(on: any, files: Record<string, string> = {}) {
  const state = { session: 'session-1', failReads: 0, failWrites: 0 }
  const writes: { path: string; text: string }[] = []
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === (WIN ? 'USERPROFILE' : 'HOME') ? HOME : undefined }))
  on('session.id', () => ({ value: state.session }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: e.path in files }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (state.failReads > 0) { state.failReads--; throw new Error('EBUSY') }
    if (!(e.path in files)) throw new Error('ENOENT')
    return { value: files[e.path] }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    if (state.failWrites > 0) { state.failWrites--; throw new Error('EBUSY') }
    writes.push(e)
    files[e.path] = e.text
    return { value: undefined }
  })
  on('session.measure', (_: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  return { writes, files, state }
}
const last = (writes: { text: string }[]) => JSON.parse(writes[writes.length - 1].text)
const OLD = '2026-11-01T10:00:00.000Z'
const resumedFile = (fiveHour: number) => JSON.stringify({ schema: 1, windows: {
  five_hour: { percentUsed: fiveHour, seenAt: OLD },
  seven_day: { percentUsed: 40, resetsAt: '2026-11-08T00:59:59.925Z', seenAt: OLD },
} })

test('两个窗口都写进 TokenDock 读的文件', async ($, on) => {
  const { writes } = engine(on)
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [
      { kind: 'five_hour', percentUsed: 6, resetsAt: '2026-11-01T22:19:59.925Z' },
      { kind: 'seven_day', percentUsed: 1, resetsAt: '2026-11-08T00:59:59.925Z' },
    ],
  })
  expect(writes.length).toBe(1)
  expect(writes[0].path).toBe(DIR + 'claude-session-1.json')
  const saved = JSON.parse(writes[0].text)
  expect(saved.schema).toBe(1)
  expect(saved.windows.five_hour.percentUsed).toBe(6)
  expect(saved.windows.seven_day.resetsAt).toBe('2026-11-08T00:59:59.925Z')
})

test('这次没带的窗口，保留这个会话上次读到的', async ($, on) => {
  const { writes } = engine(on)
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [
      { kind: 'five_hour', percentUsed: 6 },
      { kind: 'seven_day', percentUsed: 40 },
    ],
  })
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [{ kind: 'five_hour', percentUsed: 7 }],
  })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(7)
  expect(saved.windows.seven_day.percentUsed).toBe(40)
})

test('没有订阅额度（用 API Key）时什么都不写', async ($, on) => {
  const { writes } = engine(on)
  await $.session.measure({ context: CONTEXT, changed: ['context'], rateLimits: [] })
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [{ kind: 'spend_limit', percentUsed: 10 }],
  })
  expect(writes.length).toBe(0)
})

test('Claude Code 重启后恢复旧会话：先接上文件里的周额度，不被只带 5 小时的读数冲掉', async ($, on) => {
  const file = DIR + 'claude-resumed.json'
  const { writes, state } = engine(on, { [file]: resumedFile(6) })
  state.session = 'resumed'
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(9)
  expect(saved.windows.seven_day.percentUsed).toBe(40)
  expect(saved.windows.seven_day.seenAt).toBe(OLD)
})

test('同一个进程里换了会话：不把上一个会话的数写进新会话的文件', async ($, on) => {
  const { writes, state } = engine(on)
  state.session = 'a'
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [
    { kind: 'five_hour', percentUsed: 10 }, { kind: 'seven_day', percentUsed: 40 },
  ] })
  state.session = 'b'
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 50 }] })
  const saved = last(writes)
  expect(writes[writes.length - 1].path).toBe(DIR + 'claude-b.json')
  expect(saved.windows.five_hour.percentUsed).toBe(50)
  expect(saved.windows.seven_day).toBeUndefined()
})

test('数没变的事件（比如只是上下文变了）不刷新时间、不重写文件', async ($, on) => {
  const { writes } = engine(on)
  const limits = [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-11-01T22:00:00.000Z' }]
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: limits })
  const first = last(writes).windows.five_hour.seenAt
  await $.session.measure({ context: CONTEXT, changed: ['context'], rateLimits: limits })
  expect(writes.length).toBe(1)
  expect(last(writes).windows.five_hour.seenAt).toBe(first)
})

test('恢复旧会话时文件暂时读不了：这次不写，下次读到了再合并，周额度不丢', async ($, on) => {
  const file = DIR + 'claude-resumed.json'
  const { writes, state, files } = engine(on, { [file]: resumedFile(6) })
  state.session = 'resumed'
  state.failReads = 1
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  expect(writes.length).toBe(0)
  expect(JSON.parse(files[file]).windows.seven_day.percentUsed).toBe(40)
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(10)
  expect(saved.windows.seven_day.percentUsed).toBe(40)
})

test('文件读不了的那次只报了一个窗口：读数先记着，等能读了再合并，不丢', async ($, on) => {
  const file = DIR + 'claude-resumed.json'
  const { writes, state } = engine(on, { [file]: resumedFile(6) })
  state.session = 'resumed'
  state.failReads = 1
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  expect(writes.length).toBe(0)
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'seven_day', percentUsed: 50 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(9)
  expect(saved.windows.seven_day.percentUsed).toBe(50)
})

test('读不了时记下的读数，以后合并时保留当时的时间，不显得比别的会话的新读数还新', async ($, on) => {
  const file = DIR + 'claude-resumed.json'
  const { writes, state } = engine(on, { [file]: resumedFile(6) })
  state.session = 'resumed'
  state.failReads = 1
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  const between = new Date().toISOString()
  await new Promise(r => setTimeout(r, 20))
  // 同样的数、没标额度变化（比如只是上下文变了）：不能因为现在能读文件了就刷新时间
  await $.session.measure({ context: CONTEXT, changed: ['context'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(9)
  expect(saved.windows.five_hour.seenAt <= between).toBe(true)
  expect(saved.windows.seven_day.seenAt).toBe(OLD)
})

test('写文件失败后，下一个事件带着原来的时间再写', async ($, on) => {
  const { writes, state } = engine(on)
  state.failWrites = 1
  const limits = [{ kind: 'five_hour', percentUsed: 10, resetsAt: '2026-11-01T22:00:00.000Z' }]
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: limits })
  expect(writes.length).toBe(0)
  await $.session.measure({ context: CONTEXT, changed: ['context'], rateLimits: limits })
  expect(writes.length).toBe(1)
  expect(last(writes).windows.five_hour.percentUsed).toBe(10)
})

test('恢复旧会话后收到标了额度变化的新读数，和以前的数一样也刷新时间', async ($, on) => {
  const file = DIR + 'claude-resumed.json'
  const { writes, state } = engine(on, { [file]: resumedFile(10) })
  state.session = 'resumed'
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(10)
  expect(saved.windows.five_hour.seenAt).not.toBe(OLD)
  expect(saved.windows.seven_day.seenAt).toBe(OLD)
})

test('macOS 下没有 USERPROFILE 时回退到 HOME 并使用正斜杠路径', async ($, on) => {
  const writes: { path: string; text: string }[] = []
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? '/Users/me' : undefined }))
  on('session.id', () => ({ value: 'mac-session' }))
  on('fs.exists', () => ({ value: false }))
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    writes.push(e)
    return { value: undefined }
  })
  on('session.measure', (_: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [{ kind: 'five_hour', percentUsed: 15, resetsAt: '2026-11-29T08:00:00.000Z' }],
  })
  expect(writes.length).toBe(1)
  expect(writes[0].path.replace(/\\/g, '/').endsWith('/Users/me/.token-dock/claude-quota/claude-mac-session.json')).toBe(true)
  expect(JSON.parse(writes[0].text).windows.five_hour.percentUsed).toBe(15)
})
