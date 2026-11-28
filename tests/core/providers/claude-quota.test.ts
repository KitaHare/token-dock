import { mkdir, mkdtempDisposable, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readClaudeQuota } from '../../../src/core/providers/claude-quota';

const fiveHourReset = '2026-11-25T08:50:00.000Z';
const weekReset = '2026-11-29T01:00:00.000Z';

it('在两个目录间按各窗口的时间选择读数，包括本周期下调的已用百分比', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const current = join(dir.path, 'claude-quota');
  const legacy = join(dir.path, '.quota-widget');
  await mkdir(current);
  await mkdir(legacy);
  const older = join(legacy, 'claude-session.json');
  await writeFile(older, JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: 43, resetsAt: fiveHourReset, seenAt: '2026-11-25T03:30:00.000Z' },
      seven_day: { percentUsed: 23, resetsAt: weekReset, seenAt: '2026-11-25T03:59:00.000Z' },
    },
  }));
  await utimes(older, new Date('2026-11-25T04:00:00Z'), new Date('2026-11-25T04:00:00Z'));
  await writeFile(join(current, 'claude-session.json'), JSON.stringify({
    schema: 1,
    windows: {
      five_hour: { percentUsed: 2.5, resetsAt: fiveHourReset, seenAt: '2026-11-25T03:52:02.907Z' },
      seven_day: { percentUsed: 60, resetsAt: weekReset, seenAt: '2026-11-25T03:45:00.000Z' },
    },
  }));

  await expect(readClaudeQuota([current, legacy])).resolves.toEqual({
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

it('新目录不存在时仍读旧目录，窗口缺少 seenAt 时用文件修改时间', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const file = join(dir.path, 'claude-old-format.json');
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

  await expect(readClaudeQuota([join(dir.path, 'missing'), dir.path])).resolves.toEqual({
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

it('只有新目录有读数时照常返回，旧目录有坏文件也不影响', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const legacy = join(dir.path, '.quota-widget');
  await writeFile(join(dir.path, 'claude-valid.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, seenAt: fiveHourReset } },
  }));
  const expected = {
    reading: { provider: 'claude', fiveHour: { usedPercent: 12, seenAt: Date.parse(fiveHourReset) }, week: null },
    status: { ok: true },
  };
  await expect(readClaudeQuota([dir.path, legacy])).resolves.toMatchObject(expected);
  await mkdir(legacy);
  await writeFile(join(legacy, 'claude-broken.json'), '{');
  await expect(readClaudeQuota([dir.path, legacy])).resolves.toMatchObject(expected);
});

it('没有 Claude 文件时返回 no-data', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  await writeFile(join(dir.path, 'gemini.json'), JSON.stringify({
    schema: 1,
    windows: { five_hour: { percentUsed: 12, resetsAt: fiveHourReset, seenAt: fiveHourReset } },
  }));
  const noData = { reading: null, status: { ok: false, code: 'no-data' } };
  const missing = [join(dir.path, 'missing'), join(dir.path, 'also-missing')];
  await expect(readClaudeQuota([dir.path, ...missing])).resolves.toEqual(noData);
  await expect(readClaudeQuota(missing)).resolves.toEqual(noData);
});

it('有 Claude 文件但没有有效窗口时返回 bad-format', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  await writeFile(join(dir.path, 'claude-broken.json'), '{');
  await writeFile(join(dir.path, 'claude-no-windows.json'), '{"schema":1,"windows":{}}');

  await expect(readClaudeQuota([dir.path])).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'bad-format' },
  });
});

it('目录读取出错时仍可使用其他目录的读数，只剩读取错误时返回 bad-format', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-claude-'));
  const notDirectory = join(dir.path, 'not-a-directory');
  const anotherFile = join(dir.path, 'another-file');
  await writeFile(notDirectory, '');
  await writeFile(anotherFile, '');
  await writeFile(join(dir.path, 'claude-valid.json'), JSON.stringify({
    schema: 1,
    windows: { seven_day: { percentUsed: 30, seenAt: weekReset } },
  }));

  await expect(readClaudeQuota([notDirectory, dir.path])).resolves.toMatchObject({
    reading: { week: { usedPercent: 30, seenAt: Date.parse(weekReset) } },
    status: { ok: true },
  });
  await expect(readClaudeQuota([notDirectory, anotherFile])).resolves.toEqual({
    reading: null,
    status: { ok: false, code: 'bad-format' },
  });
});
