import { mkdir, mkdtempDisposable, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readClaudeQuota } from '../../../src/core/providers/claude-quota';

const fiveHourReset = '2026-11-25T08:50:00.000Z';
const weekReset = '2026-11-29T01:00:00.000Z';

it('在同一目录的多个会话中按各窗口的 seenAt 选择最新读数，包括本周期下调的已用百分比', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const firstSession = join(dir.path, 'claude-session-a.json');
  await writeFile(firstSession, JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: 43, resetsAt: fiveHourReset, seenAt: '2026-11-25T03:30:00.000Z' },
      seven_day: { percentUsed: 23, resetsAt: weekReset, seenAt: '2026-11-25T03:59:00.000Z' },
    },
  }));
  await utimes(firstSession, new Date('2026-11-25T04:00:00Z'), new Date('2026-11-25T04:00:00Z'));
  await writeFile(join(dir.path, 'claude-session-b.json'), JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: 2.5, resetsAt: fiveHourReset, seenAt: '2026-11-25T03:52:02.907Z' },
      seven_day: { percentUsed: 60, resetsAt: weekReset, seenAt: '2026-11-25T03:45:00.000Z' },
    },
  }));

  await expect(readClaudeQuota(dir.path)).resolves.toEqual({
    reading: {
      provider: 'claude',
      fiveHour: { usedPercent: 2.5, resetsAt: Date.parse(fiveHourReset), seenAt: Date.parse('2026-11-25T03:52:02.907Z') },
      week: { usedPercent: 23, resetsAt: Date.parse(weekReset), seenAt: Date.parse('2026-11-25T03:59:00.000Z') },
      plan: null,
      seenAt: Date.parse('2026-11-25T03:59:00.000Z'),
    },
    status: { ok: true },
  });
});

it('窗口缺少 seenAt 时用文件修改时间', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const file = join(dir.path, 'claude-no-seen-at.json');
  await writeFile(file, JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, resetsAt: fiveHourReset } },
  }));
  const mtime = new Date('2026-11-25T03:52:00.000Z');
  await utimes(file, mtime, mtime);
  await writeFile(join(dir.path, 'claude-earlier-reading.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 50, resetsAt: fiveHourReset, seenAt: '2026-11-25T03:00:00Z' } },
  }));

  await expect(readClaudeQuota(dir.path)).resolves.toEqual({
    reading: {
      provider: 'claude',
      fiveHour: { usedPercent: 12, resetsAt: Date.parse(fiveHourReset), seenAt: mtime.getTime() },
      week: null,
      plan: null,
      seenAt: mtime.getTime(),
    },
    status: { ok: true },
  });
});

it('同一目录的坏文件不影响其他会话的读数', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  await writeFile(join(dir.path, 'claude-broken.json'), '{');
  await writeFile(join(dir.path, 'claude-valid.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, seenAt: fiveHourReset } },
  }));

  await expect(readClaudeQuota(dir.path)).resolves.toMatchObject({
    reading: { provider: 'claude', fiveHour: { usedPercent: 12, seenAt: Date.parse(fiveHourReset) }, week: null },
    status: { ok: true },
  });
});

it('额度目录不存在时返回 no-data', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));

  await expect(readClaudeQuota(join(dir.path, 'missing'))).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'no-data' },
  });
});

it('没有 Claude 文件时返回 no-data', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  await writeFile(join(dir.path, 'gemini.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, resetsAt: fiveHourReset, seenAt: fiveHourReset } },
  }));

  await expect(readClaudeQuota(dir.path)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'no-data' },
  });
});

it('只有旧额度目录有有效读数时返回 no-data', async () => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const claudeQuotaDir = join(home.path, '.token-dock', 'claude-quota');
  const oldQuotaDir = join(home.path, '.quota-widget');
  await mkdir(claudeQuotaDir, { recursive: true });
  await mkdir(oldQuotaDir);
  await writeFile(join(oldQuotaDir, 'claude-session.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, resetsAt: fiveHourReset, seenAt: fiveHourReset } },
  }));

  await expect(readClaudeQuota(claudeQuotaDir)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'no-data' },
  });
});

it('有 Claude 文件但没有有效窗口时返回 bad-format', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  await writeFile(join(dir.path, 'claude-broken.json'), '{');
  await writeFile(join(dir.path, 'claude-no-windows.json'), '{"schema":1,"windows":{}}');

  await expect(readClaudeQuota(dir.path)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'bad-format' },
  });
});

it('额度目录读取出错时返回 bad-format', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const notDirectory = join(dir.path, 'not-a-directory');
  await writeFile(notDirectory, '');

  await expect(readClaudeQuota(notDirectory)).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'bad-format' },
  });
});
