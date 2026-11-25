// 第 03 轮（套餐名）：R-017 Claude 从 ~/.claude.json 只取 organizationType；R-018 Gemini 从 Antigravity 用户状态只取订阅名。
// C-007、C-008：两个来源旁边都有账号信息，测试里塞假的邮箱和账号 id，检查不会出现在任何返回值和库里。
import { mkdtempDisposable, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { parseGeminiPlan } from '../../../src/core/providers/antigravity';
import { parseClaudePlan, readClaudePlan } from '../../../src/core/providers/claude-quota';
import { PLAN_EVERY_MS, PLAN_RETRY_MS, QuotaService } from '../../../src/core/providers/quota-service';
import { UsageStore } from '../../../src/core/storage/usage-store';
import type { QuotaReading } from '../../../src/core/types';

const FAKE_EMAIL = 'fake.person@example.invalid';
const FAKE_ACCOUNT = '00000000-1111-2222-3333-444444444444';
const now = Date.parse('2026-11-25T04:00:00Z');
const resetTime = '2026-11-25T10:00:00Z';

/** 照 ~/.claude.json 的真实结构编的假文件：账号对象里有邮箱、账号 id，还有套餐类型。 */
function claudeConfig(organizationType: string | null): string {
  return JSON.stringify({
    numStartups: 12,
    oauthAccount: {
      accountUuid: FAKE_ACCOUNT,
      emailAddress: FAKE_EMAIL,
      organizationUuid: FAKE_ACCOUNT,
      billingType: 'google_play_subscription',
      ...(organizationType ? { organizationType } : {}),
      organizationRateLimitTier: 'default_claude_ai',
    },
  }, null, 2);
}

/** 照 GetUserStatus 的真实结构编的假返回（只留相关几个字段）。 */
function userStatus(tierName: unknown): string {
  return JSON.stringify({
    userStatus: {
      name: 'Fake Person',
      email: FAKE_EMAIL,
      planStatus: { planInfo: { teamsTier: 'TEAMS_TIER_PRO', planName: 'Pro' } },
      userTier: { id: 'g1-pro-tier', name: tierName, description: 'Google AI Pro' },
    },
  });
}

it('Claude：只取 organizationType，映射成显示名；没有、格式不对时为空（R-017）', () => {
  expect(parseClaudePlan(claudeConfig('claude_pro'))).toBe('Pro');
  expect(parseClaudePlan(claudeConfig('claude_max'))).toBe('Max');
  expect(parseClaudePlan(claudeConfig('claude_team'))).toBe('Team');
  expect(parseClaudePlan(claudeConfig('claude_enterprise'))).toBe('Enterprise');
  expect(parseClaudePlan(claudeConfig('claude_max_20x'))).toBe('Max 20x');
  expect(parseClaudePlan(claudeConfig(null))).toBeNull();
  expect(parseClaudePlan(claudeConfig('pro'))).toBeNull();
  expect(parseClaudePlan(claudeConfig('claude_' + FAKE_EMAIL))).toBeNull();
  expect(parseClaudePlan('not json at all')).toBeNull();
});

it('Claude：文件不存在时为空', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  await expect(readClaudePlan(join(dir.path, '.claude.json'))).resolves.toBeNull();
});

it('Gemini：只取 userStatus.userTier.name；带 @、空的、太长的、不是字符串的都当没读到（R-018、C-007）', () => {
  expect(parseGeminiPlan(userStatus('Google AI Pro'))).toBe('Google AI Pro');
  expect(parseGeminiPlan(userStatus(FAKE_EMAIL))).toBeNull();
  expect(parseGeminiPlan(userStatus('  '))).toBeNull();
  expect(parseGeminiPlan(userStatus('x'.repeat(41)))).toBeNull();
  expect(parseGeminiPlan(userStatus(42))).toBeNull();
  expect(parseGeminiPlan('{}')).toBeNull();
});

it('额度服务：Claude 套餐每小时读一次；读不到沿用上次的、5 分钟后再试；邮箱和账号 id 不进返回值和库（R-017、C-008）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const config = join(dir.path, '.claude.json');
  await writeFile(config, claudeConfig('claude_pro'));
  await writeFile(join(dir.path, 'claude-s.json'), JSON.stringify({
    schema: 1, windows: { five_hour: { percentUsed: 10, resetsAt: resetTime, seenAt: new Date(now - 1000).toISOString() } },
  }));
  const store = UsageStore.open(':memory:');
  let clock = now;
  const http = createGuardedHttp(vi.fn<RawRequest>());
  const service = new QuotaService({
    store, claudeDir: dir.path, claudeConfigFile: config, codexRoots: [],
    gemini: { hubDir: dir.path, http, listServers: async () => [] },
    deepseek: { http, getApiKey: () => null },
    now: () => clock,
  });
  const plan = () => (service.states().find((s) => s.provider === 'claude')?.reading as QuotaReading | null)?.plan;

  await service.refresh(['claude']);
  expect(plan()).toBe('Pro');

  // 不到一小时：文件改了也不重读
  await writeFile(config, claudeConfig('claude_max'));
  clock = now + PLAN_EVERY_MS - 1;
  await service.refresh(['claude']);
  expect(plan()).toBe('Pro');

  // 到一小时：重读
  clock = now + PLAN_EVERY_MS;
  await service.refresh(['claude']);
  expect(plan()).toBe('Max');

  // 文件没了：沿用上次的；5 分钟内不再试，5 分钟后再试
  await rm(config);
  clock += PLAN_EVERY_MS;
  await service.refresh(['claude']);
  expect(plan()).toBe('Max');
  await writeFile(config, claudeConfig('claude_team'));
  clock += PLAN_RETRY_MS - 1;
  await service.refresh(['claude']);
  expect(plan()).toBe('Max');
  clock += 1;
  await service.refresh(['claude']);
  expect(plan()).toBe('Team');

  expect(store.latestQuota('claude')?.plan).toBe('Team');
  const everything = JSON.stringify([service.states(), store.latestQuota('claude')]);
  expect(everything).not.toContain(FAKE_EMAIL);
  expect(everything).not.toContain(FAKE_ACCOUNT);
  store.close();
});

it('额度服务：Gemini 额度读成功后在同一端口查用户状态取订阅名，每小时一次；邮箱不进返回值和库（R-018、C-007）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const hubFile = join(dir.path, 'hub_53711.json');
  await writeFile(hubFile, JSON.stringify({ pid: 12345, httpPort: 53711, csrfToken: 'fake-plan-token' }));
  await utimes(hubFile, new Date(now), new Date(now));
  const quotaText = JSON.stringify({ response: { groups: [{ displayName: 'Gemini Models', buckets: [
    { window: 'weekly', remainingFraction: 0.5, resetTime },
    { window: '5h', remainingFraction: 0.75, resetTime },
  ] }] } });
  const raw = vi.fn<RawRequest>(async (req) => ({ status: 200, text: req.url.endsWith('GetUserStatus') ? userStatus('Google AI Pro') : quotaText }));
  const store = UsageStore.open(':memory:');
  let clock = now;
  const http = createGuardedHttp(raw);
  const service = new QuotaService({
    store, claudeDir: dir.path, codexRoots: [],
    gemini: { hubDir: dir.path, http, listServers: async () => [{ pid: 12345, listeningPorts: [53711] }] },
    deepseek: { http, getApiKey: () => null },
    now: () => clock,
  });
  const statusCalls = () => raw.mock.calls.filter(([req]) => req.url.endsWith('GetUserStatus'));

  await service.refresh(['gemini']);
  expect(service.states().find((s) => s.provider === 'gemini')?.reading).toMatchObject({ plan: 'Google AI Pro', fiveHour: { usedPercent: 25 } });
  expect(statusCalls()).toHaveLength(1);
  expect(new URL(statusCalls()[0]![0].url).hostname).toBe('127.0.0.1');

  clock = now + 20_000;
  await service.refresh(['gemini']);
  expect(statusCalls()).toHaveLength(1);
  expect((service.states().find((s) => s.provider === 'gemini')?.reading as QuotaReading | null)?.plan).toBe('Google AI Pro');

  clock = now + PLAN_EVERY_MS;
  await service.refresh(['gemini']);
  expect(statusCalls()).toHaveLength(2);

  expect(store.latestQuota('gemini')?.plan).toBe('Google AI Pro');
  expect(JSON.stringify([service.states(), store.latestQuota('gemini')])).not.toContain(FAKE_EMAIL);
  store.close();
});
