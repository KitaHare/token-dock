import { expect, test } from 'claude-code/testing'

// 跑法：claude plugin test claude-plugin（在仓库根目录）
const DIR = 'C:\\Users\\me\\.token-dock\\claude-quota\\'
const CONTEXT = { window: 1000000 }

// 假的引擎：会话 id 可以换；fs.read 读的是之前写过的内容（files 可以预先放东西，模拟 Claude Code 重启前留下的文件）
function engine(on: any, files: Record<string, string> = {}) {
  const state = { session: 'session-1' }
  const writes: { path: string; text: string }[] = []
  on('env.get', () => ({ value: 'C:\\Users\\me' }))
  on('session.id', () => ({ value: state.session }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (!(e.path in files)) throw new Error('ENOENT')
    return { value: files[e.path] }
  })
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    writes.push(e)
    files[e.path] = e.text
    return { value: undefined }
  })
  on('session.measure', (_: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  return { writes, files, state }
}
const last = (writes: { text: string }[]) => JSON.parse(writes[writes.length - 1].text)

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
  const before = { schema: 1, windows: {
    five_hour: { percentUsed: 6, seenAt: '2026-11-01T10:00:00.000Z' },
    seven_day: { percentUsed: 40, resetsAt: '2026-11-08T00:59:59.925Z', seenAt: '2026-11-01T10:00:00.000Z' },
  } }
  const { writes, state } = engine(on, { [file]: JSON.stringify(before) })
  state.session = 'resumed'
  await $.session.measure({ context: CONTEXT, changed: ['rateLimits'], rateLimits: [{ kind: 'five_hour', percentUsed: 9 }] })
  const saved = last(writes)
  expect(saved.windows.five_hour.percentUsed).toBe(9)
  expect(saved.windows.seven_day.percentUsed).toBe(40)
  expect(saved.windows.seven_day.seenAt).toBe('2026-11-01T10:00:00.000Z')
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
