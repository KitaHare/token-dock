import { expect, test } from 'claude-code/testing'

// 跑法：claude plugin test claude-plugin（在仓库根目录）
const FILE = 'C:\\Users\\me\\.token-dock\\claude-quota\\claude-session-1.json'
const CONTEXT = { window: 1000000 }

function engine(on: any) {
  const writes: { path: string; text: string }[] = []
  on('env.get', () => ({ value: 'C:\\Users\\me' }))
  on('session.id', () => ({ value: 'session-1' }))
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    writes.push(e)
    return { value: undefined }
  })
  on('session.measure', (_: unknown, e: { changed: string[] }) => ({ changed: e.changed }))
  return writes
}

test('两个窗口都写进 TokenDock 读的文件', async ($, on) => {
  const writes = engine(on)
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [
      { kind: 'five_hour', percentUsed: 6, resetsAt: '2026-11-01T22:19:59.925Z' },
      { kind: 'seven_day', percentUsed: 1, resetsAt: '2026-11-08T00:59:59.925Z' },
    ],
  })
  expect(writes.length).toBe(1)
  expect(writes[0].path).toBe(FILE)
  const saved = JSON.parse(writes[0].text)
  expect(saved.schema).toBe(1)
  expect(saved.windows.five_hour.percentUsed).toBe(6)
  expect(saved.windows.seven_day.resetsAt).toBe('2026-11-08T00:59:59.925Z')
})

test('这次没带的窗口，保留这个会话上次读到的', async ($, on) => {
  const writes = engine(on)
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
  const saved = JSON.parse(writes[writes.length - 1].text)
  expect(saved.windows.five_hour.percentUsed).toBe(7)
  expect(saved.windows.seven_day.percentUsed).toBe(40)
})

test('没有订阅额度（用 API Key）时什么都不写', async ($, on) => {
  const writes = engine(on)
  await $.session.measure({ context: CONTEXT, changed: ['context'], rateLimits: [] })
  await $.session.measure({
    context: CONTEXT,
    changed: ['rateLimits'],
    rateLimits: [{ kind: 'spend_limit', percentUsed: 10 }],
  })
  expect(writes.length).toBe(0)
})
