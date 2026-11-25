import { mkdtempDisposable, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { readGeminiQuota } from '../../../src/core/providers/antigravity';

const now = Date.parse('2026-11-25T03:52:00Z');
const csrfToken = 'fake-csrf-secret-782';
const fiveHourReset = '2026-11-25T05:36:17Z';
const weeklyReset = '2026-11-30T20:20:23Z';
// 结构照 2026-11-25 真机返回（组名在 displayName；满着的档没有 resetTime），说明文字换成了占位
const quotaText = JSON.stringify({
  response: {
    groups: [
      {
        displayName: 'Gemini Models',
        description: 'placeholder',
        buckets: [
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.573, resetTime: weeklyReset },
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', resetTime: fiveHourReset },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
          { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
        ],
      },
    ],
    description: 'placeholder',
  },
  ignored: csrfToken,
});

async function writeHub(dir: string, pid: number, httpPort: number, mtimeMs = now, token = csrfToken) {
  const path = join(dir, 'hub_' + httpPort + '.json');
  await writeFile(path, JSON.stringify({ pid, httpPort, csrfToken: token }));
  await utimes(path, new Date(mtimeMs), new Date(mtimeMs));
}

it('只把令牌发到和进程匹配的回环端口，并读取 Gemini Models 的完整额度', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711, now - 3_000);
  await writeHub(dir.path, 12345, 53712, now - 2_000, 'fake-stale-port-token');
  await writeHub(dir.path, 99999, 53713, now - 1_000, 'fake-stale-pid-token');
  const raw = vi.fn<RawRequest>().mockResolvedValue({ status: 200, text: quotaText });

  const result = await readGeminiQuota({
    hubDir: dir.path,
    http: createGuardedHttp(raw),
    listServers: async () => [
      { pid: 12345, listeningPorts: [53711] },
      { pid: 54321, listeningPorts: [53712, 53713] },
    ],
  }, now);

  expect(raw).toHaveBeenCalledExactlyOnceWith({
    method: 'POST',
    url: 'http://127.0.0.1:53711/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
    headers: {
      'Content-Type': 'application/json',
      'X-Codeium-Csrf-Token': csrfToken,
      'Connect-Protocol-Version': '1',
    },
    body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
    timeoutMs: 5_000,
  });
  expect(result).toEqual({
    reading: {
      provider: 'gemini',
      fiveHour: { usedPercent: 100, resetsAt: Date.parse(fiveHourReset) },
      week: { usedPercent: expect.closeTo(42.7, 8), resetsAt: Date.parse(weeklyReset) },
      plan: null,
      seenAt: now,
    },
    status: { ok: true },
  });
  expect(JSON.stringify(result)).not.toContain(csrfToken);
});

it('先试最新的 hub，失败后改试其他端口，下次优先仍匹配的成功端口', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711, now - 1_000);
  await writeHub(dir.path, 54321, 53712, now);
  let servers = [
    { pid: 12345, listeningPorts: [53711] },
    { pid: 54321, listeningPorts: [53712] },
  ];
  const raw = vi.fn<RawRequest>()
    .mockResolvedValueOnce({ status: 200, text: '{"response":{"groups":[]}}' })
    .mockResolvedValue({ status: 200, text: quotaText });
  const deps = { hubDir: dir.path, http: createGuardedHttp(raw), listServers: async () => servers };

  await expect(readGeminiQuota(deps, now)).resolves.toMatchObject({ status: { ok: true } });
  await expect(readGeminiQuota(deps, now + 1_000)).resolves.toMatchObject({ status: { ok: true } });
  servers = [{ pid: 54321, listeningPorts: [53712] }];
  await expect(readGeminiQuota(deps, now + 2_000)).resolves.toMatchObject({ status: { ok: true } });
  expect(raw.mock.calls.map(([request]) => new URL(request.url).port)).toEqual(['53712', '53711', '53711', '53712']);
});

it('没有运行中的服务，或端口已换了归属时，返回 not-running', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711);
  const raw = vi.fn<RawRequest>();
  const deps = { hubDir: dir.path, http: createGuardedHttp(raw) };
  await expect(readGeminiQuota({ ...deps, listServers: async () => [] }, now)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'not-running' },
  });
  await expect(readGeminiQuota({
    ...deps,
    listServers: async () => [{ pid: 12345, listeningPorts: [53712] }],
  }, now)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'not-running', detail: expect.any(String) },
  });
  expect(raw).not.toHaveBeenCalled();
});

it('额度满着的那一档没有 resetTime 时按剩 100%、重置时间未知；也认旧的 name 字段', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711);
  const raw = vi.fn<RawRequest>().mockResolvedValue({
    status: 200,
    text: JSON.stringify({ response: { groups: [{ name: 'Gemini Models', buckets: [
      { window: '5h', remainingFraction: 1 },
      { window: 'weekly', remainingFraction: 0.25, resetTime: weeklyReset },
    ] }] } }),
  });
  const result = await readGeminiQuota({
    hubDir: dir.path,
    http: createGuardedHttp(raw),
    listServers: async () => [{ pid: 12345, listeningPorts: [53711] }],
  }, now);
  expect(result.reading).toEqual({
    provider: 'gemini',
    fiveHour: { usedPercent: 0, resetsAt: null },
    week: { usedPercent: 75, resetsAt: Date.parse(weeklyReset) },
    plan: null,
    seenAt: now,
  });
});

it.each([
  { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.5, resetTime: fiveHourReset }] },
  {
    displayName: 'Gemini Models',
    buckets: [
      { window: '5h', remainingFraction: null, resetTime: fiveHourReset },
      { window: 'weekly', remainingFraction: 0.4, resetTime: weeklyReset },
    ],
  },
  {
    displayName: 'Gemini Models',
    buckets: [
      { window: '5h', remainingFraction: 0.5, resetTime: 'not-a-time' },
      { window: 'weekly', remainingFraction: 0.4, resetTime: weeklyReset },
    ],
  },
  {
    displayName: 'Gemini 4 Argon',
    buckets: [
      { window: '5h', remainingFraction: 0.5, resetTime: fiveHourReset },
      { window: 'weekly', remainingFraction: 0.4, resetTime: weeklyReset },
    ],
  },
])('缺窗口、无效用量或不匹配的分组返回 bad-format %#', async (group) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711);
  const raw = vi.fn<RawRequest>().mockResolvedValue({
    status: 200,
    text: JSON.stringify({ response: { groups: [group] } }),
  });
  await expect(readGeminiQuota({
    hubDir: dir.path,
    http: createGuardedHttp(raw),
    listServers: async () => [{ pid: 12345, listeningPorts: [53711] }],
  }, now)).resolves.toEqual({ reading: null, status: { ok: false, code: 'bad-format' } });
});

it('连接失败返回 network，状态里没有令牌或底层异常', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-gemini-'));
  await writeHub(dir.path, 12345, 53711);
  const raw = vi.fn<RawRequest>().mockRejectedValue(new Error('socket timeout ' + csrfToken));
  const result = await readGeminiQuota({
    hubDir: dir.path,
    http: createGuardedHttp(raw),
    listServers: async () => [{ pid: 12345, listeningPorts: [53711] }],
  }, now);

  expect(result).toEqual({ reading: null, status: { ok: false, code: 'network' } });
  expect(JSON.stringify(result)).not.toContain(csrfToken);
});
