// 第 03 轮（套餐名）：R-017 Claude 从 ~/.claude.json 只取 organizationType；R-018 Gemini 从 Antigravity 用户状态只取订阅名。
// C-007、C-008：两个来源旁边都有账号信息，测试里塞假的邮箱和账号 id，检查不会出现在任何返回值和库里。
// 套餐和额度各读各的（审查第 1 轮第 2 条）；间隔用写死的 1 小时、5 分钟核对（第 4 条）。
import { mkdtempDisposable, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGuardedHttp, type RawRequest } from '../../../src/core/net/guarded-fetch';
import { parseGeminiPlan } from '../../../src/core/providers/antigravity';
import { parseClaudePlan, readClaudePlan } from '../../../src/core/providers/claude-quota';
import { QuotaService } from '../../../src/core/providers/quota-service';
import { UsageStore } from '../../../src/core/storage/usage-store';

const HOUR = 3_600_000;
const FIVE_MINUTES = 300_000;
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

const quotaText = JSON.stringify({ response: { groups: [{ displayName: 'Gemini Models', buckets: [
  { window: 'weekly', remainingFraction: 0.5, resetTime },
  { window: '5h', remainingFraction: 0.75, resetTime },
] }] } });

it('Claude：只取 organizationType；Max 的各种档位都显示 Max；结果只会是字符串或空（R-017、N-010）', () => {
  expect(parseClaudePlan(claudeConfig('claude_pro'))).toBe('Pro');
  expect(parseClaudePlan(claudeConfig('claude_max'))).toBe('Max');
  expect(parseClaudePlan(claudeConfig('claude_max_20x'))).toBe('Max');
  expect(parseClaudePlan(claudeConfig('claude_max_5x'))).toBe('Max');
  expect(parseClaudePlan(claudeConfig('claude_team'))).toBe('Team');
  expect(parseClaudePlan(claudeConfig('claude_enterprise'))).toBe('Enterprise');
  // 对象自带的名字不能查出函数来（审查第 1 轮第 1 条）
  expect(parseClaudePlan(claudeConfig('claude_constructor'))).toBe('Constructor');
  expect(parseClaudePlan(claudeConfig('claude_tostring'))).toBe('Tostring');
  expect(parseClaudePlan(claudeConfig(null))).toBeNull();
  expect(parseClaudePlan(claudeConfig('pro'))).toBeNull();
  expect(parseClaudePlan(claudeConfig('claude_' + FAKE_EMAIL))).toBeNull();
  expect(parseClaudePlan('not json at all')).toBeNull();
});

it('Claude：文件不存在时为空', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  await expect(readClaudePlan(join(dir.path, '.claude.json'))).resolves.toBeNull();
});

const planPadding = ' '.repeat(220) + '\n';
it.each([
  ['单空格', '', ' '],
  ['冒号两边各 220 个空格和换行', planPadding, planPadding],
])('Claude：%s时能读到套餐，正则输入不留存合成配置里的邮箱和账号 id', async (_label, beforeColon, afterColon) => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const config = join(dir.path, '.claude.json');
  const input = JSON.stringify({ oauthAccount: { accountUuid: FAKE_ACCOUNT, organizationType: 'claude_pro', emailAddress: FAKE_EMAIL } })
    .replace('"organizationType":', `"organizationType"${beforeColon}:${afterColon}`);
  await writeFile(config, input, 'utf8');

  const plan = await readClaudePlan(config);
  const lastInput = RegExp.input;
  expect(plan).toBe('Pro');
  expect(lastInput === input).toBe(false);
  expect(lastInput.includes(FAKE_EMAIL)).toBe(false);
  expect(lastInput.includes(FAKE_ACCOUNT)).toBe(false);
});

it('Gemini：只取 userStatus.userTier.name；带 @、空的、太长的、不是字符串的都当没读到（R-018、C-007）', () => {
  expect(parseGeminiPlan(userStatus('Google AI Pro'))).toBe('Google AI Pro');
  expect(parseGeminiPlan(userStatus(FAKE_EMAIL))).toBeNull();
  expect(parseGeminiPlan(userStatus('  '))).toBeNull();
  expect(parseGeminiPlan(userStatus('x'.repeat(41)))).toBeNull();
  expect(parseGeminiPlan(userStatus(42))).toBeNull();
  expect(parseGeminiPlan('{}')).toBeNull();
});

async function claudeSetup(dir: string, withQuotaFile: boolean) {
  const config = join(dir, '.claude.json');
  await writeFile(config, claudeConfig('claude_pro'));
  if (withQuotaFile) {
    await writeFile(join(dir, 'claude-s.json'), JSON.stringify({
      schema: 1, windows: { five_hour: { percentUsed: 10, resetsAt: resetTime, seenAt: new Date(now - 1000).toISOString() } },
    }));
  }
  const store = UsageStore.open(':memory:');
  const clock = { t: now };
  const http = createGuardedHttp(vi.fn<RawRequest>());
  const service = new QuotaService({
    store, claudeDir: dir, claudeConfigFile: config, codexRoots: [],
    gemini: { hubDir: dir, http, listServers: async () => [] },
    deepseek: { http, getApiKey: () => null },
    now: () => clock.t,
  });
  const plan = () => service.states().find((s) => s.provider === 'claude')?.plan;
  return { config, store, clock, service, plan };
}

it('Claude 套餐每小时读一次；读不到沿用上次的、5 分钟后再试；邮箱和账号 id 不进返回值和库（R-017、C-008）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const { config, store, clock, service, plan } = await claudeSetup(dir.path, true);

  await service.refresh(['claude']);
  await service.refreshPlan('claude');
  expect(plan()).toBe('Pro');

  // 不到一小时：文件改了也不重读
  await writeFile(config, claudeConfig('claude_max'));
  clock.t = now + HOUR - 1;
  await service.refreshPlan('claude');
  expect(plan()).toBe('Pro');
  // 到一小时：重读
  clock.t = now + HOUR;
  await service.refreshPlan('claude');
  expect(plan()).toBe('Max');

  // 文件没了：沿用上次的；5 分钟内不再试，5 分钟后再试
  await rm(config);
  clock.t += HOUR;
  await service.refreshPlan('claude');
  expect(plan()).toBe('Max');
  await writeFile(config, claudeConfig('claude_team'));
  clock.t += FIVE_MINUTES - 1;
  await service.refreshPlan('claude');
  expect(plan()).toBe('Max');
  clock.t += 1;
  await service.refreshPlan('claude');
  expect(plan()).toBe('Team');

  // 读到新套餐时，库里的额度读数也带上（下次启动、来源读不到时还能显示）
  await service.refresh(['claude']);
  expect(store.latestQuota('claude')?.plan).toBe('Team');
  const everything = JSON.stringify([service.states(), store.latestQuota('claude')]);
  expect(everything).not.toContain(FAKE_EMAIL);
  expect(everything).not.toContain(FAKE_ACCOUNT);
  store.close();
});

it('Claude：额度文件读不到时套餐照样读到并显示（套餐和额度互不拖累）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const { store, service, plan } = await claudeSetup(dir.path, false);
  await service.refresh(['claude']);
  await service.refreshPlan('claude');
  expect(service.states().find((s) => s.provider === 'claude')?.reading).toBeNull();
  expect(plan()).toBe('Pro');
  store.close();
});

it('Claude：未知的套餐后缀不影响额度写库（审查第 1 轮第 1 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const { config, store, service, plan } = await claudeSetup(dir.path, true);
  await writeFile(config, claudeConfig('claude_constructor'));
  await service.refreshPlan('claude');
  await service.refresh(['claude']);
  expect(plan()).toBe('Constructor');
  expect(service.states().find((s) => s.provider === 'claude')?.status).toEqual({ ok: true });
  expect(store.latestQuota('claude')).toMatchObject({ plan: 'Constructor', fiveHour: { usedPercent: 10 } });
  store.close();
});

async function geminiSetup(dir: string, raw: RawRequest) {
  const hubFile = join(dir, 'hub_53711.json');
  await writeFile(hubFile, JSON.stringify({ pid: 12345, httpPort: 53711, csrfToken: 'fake-plan-token' }));
  await utimes(hubFile, new Date(now), new Date(now));
  // 另一个回环端口属于别的进程，不许把令牌发过去
  await writeFile(join(dir, 'hub_53799.json'), JSON.stringify({ pid: 99999, httpPort: 53799, csrfToken: 'fake-other-token' }));
  const store = UsageStore.open(':memory:');
  const clock = { t: now };
  const http = createGuardedHttp(raw);
  const service = new QuotaService({
    store, claudeDir: dir, codexRoots: [],
    gemini: { hubDir: dir, http, listServers: async () => [{ pid: 12345, listeningPorts: [53711] }] },
    deepseek: { http, getApiKey: () => null },
    now: () => clock.t,
  });
  const plan = () => service.states().find((s) => s.provider === 'gemini')?.plan;
  return { store, clock, service, plan };
}

it('Gemini：POST 到已核对端口的用户状态接口，带令牌和固定请求体；每小时一次；邮箱不进返回值和库（R-018、C-007）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  const raw = vi.fn<RawRequest>(async (req) => ({ status: 200, text: req.url.endsWith('GetUserStatus') ? userStatus('Google AI Pro') : quotaText }));
  const { store, clock, service, plan } = await geminiSetup(dir.path, raw);
  const statusCalls = () => raw.mock.calls.map(([req]) => req).filter((req) => req.url.endsWith('GetUserStatus'));

  await service.refresh(['gemini']);
  await service.refreshPlan('gemini');
  expect(plan()).toBe('Google AI Pro');
  expect(statusCalls()).toEqual([{
    method: 'POST',
    url: 'http://127.0.0.1:53711/exa.language_server_pb.LanguageServerService/GetUserStatus',
    headers: { 'Content-Type': 'application/json', 'X-Codeium-Csrf-Token': 'fake-plan-token', 'Connect-Protocol-Version': '1' },
    body: JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }),
    timeoutMs: 5_000,
  }]);

  clock.t = now + HOUR - 1;
  await service.refreshPlan('gemini');
  expect(statusCalls()).toHaveLength(1);
  clock.t = now + HOUR;
  await service.refreshPlan('gemini');
  expect(statusCalls()).toHaveLength(2);

  await service.refresh(['gemini']);
  expect(store.latestQuota('gemini')?.plan).toBe('Google AI Pro');
  expect(JSON.stringify([service.states(), store.latestQuota('gemini')])).not.toContain(FAKE_EMAIL);
  store.close();
});

it('Gemini：用户状态读不到时沿用上次的，5 分钟后再试', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  let statusText = userStatus('Google AI Pro');
  const raw = vi.fn<RawRequest>(async (req) => ({ status: 200, text: req.url.endsWith('GetUserStatus') ? statusText : quotaText }));
  const { store, clock, service, plan } = await geminiSetup(dir.path, raw);
  await service.refreshPlan('gemini');
  expect(plan()).toBe('Google AI Pro');

  statusText = '{"oops":';
  clock.t = now + HOUR;
  await service.refreshPlan('gemini');
  expect(plan()).toBe('Google AI Pro');
  statusText = userStatus('Google AI Ultra');
  clock.t += FIVE_MINUTES - 1;
  await service.refreshPlan('gemini');
  expect(plan()).toBe('Google AI Pro');
  clock.t += 1;
  await service.refreshPlan('gemini');
  expect(plan()).toBe('Google AI Ultra');
  store.close();
});

it('Gemini：额度返回缺窗口时套餐照样读到；用户状态请求慢时额度照常先出来（审查第 1 轮第 2 条）', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'token-dock-plan-'));
  let releaseStatus!: () => void;
  const statusGate = new Promise<void>((r) => { releaseStatus = r; });
  let badQuota = true;
  const raw = vi.fn<RawRequest>(async (req) => {
    if (req.url.endsWith('GetUserStatus')) {
      await statusGate;
      return { status: 200, text: userStatus('Google AI Pro') };
    }
    return { status: 200, text: badQuota ? '{"response":{"groups":[]}}' : quotaText };
  });
  const { store, service, plan } = await geminiSetup(dir.path, raw);

  const planDone = service.refreshPlan('gemini');
  // 用户状态还卡着：额度刷新不等它
  badQuota = false;
  await service.refresh(['gemini']);
  expect(service.states().find((s) => s.provider === 'gemini')?.reading).toMatchObject({ fiveHour: { usedPercent: 25 } });

  // 额度缺窗口（格式不认识）时，套餐照样读到
  badQuota = true;
  releaseStatus();
  await planDone;
  await service.refresh(['gemini']);
  expect(service.states().find((s) => s.provider === 'gemini')?.status).toEqual({ ok: false, code: 'bad-format' });
  expect(plan()).toBe('Google AI Pro');
  store.close();
});
