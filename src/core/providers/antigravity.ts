import { open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { GuardedHttp } from '../net/guarded-fetch';
import type { QuotaReading, QuotaWindowReading } from '../types';
import { parseJson, parseTime, record } from './parse';
import { failed, type SourceResult } from './source-result';

export interface AntigravityServer { pid: number; listeningPorts: number[]; }

export interface GeminiDeps {
  hubDir: string;
  http: GuardedHttp;
  /** 返回运行中的 Antigravity 语言服务，以及各自监听的 127.0.0.1 端口。 */
  listServers: () => Promise<AntigravityServer[]>;
}

const HOST = '127.0.0.1';
const QUOTA_PATH = '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary';
const REQUEST_BODY = JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } });
const lastSuccessfulPorts = new Map<string, number>();

function parseReading(text: string, now: number): QuotaReading | null {
  const response = record(record(parseJson(text))?.response);
  const groups = response?.groups;
  if (!Array.isArray(groups)) return null;

  // 真实返回里组名在 displayName（2026-11-25 实测）；也认 name，防止以后改回去
  const group = groups.map(record).find((entry) => (entry?.displayName ?? entry?.name) === 'Gemini Models');
  if (!Array.isArray(group?.buckets)) return null;

  let fiveHour: QuotaWindowReading | null = null;
  let week: QuotaWindowReading | null = null;
  for (const value of group.buckets) {
    const bucket = record(value);
    if (bucket?.window !== '5h' && bucket?.window !== 'weekly') continue;

    const remaining = bucket.remainingFraction === undefined ? 0 : bucket.remainingFraction;
    // 额度满着（这一档没用过）时没有 resetTime（2026-11-25 实测），重置时间记为未知
    const resetsAt = bucket.resetTime === undefined ? null : parseTime(bucket.resetTime);
    if (typeof remaining !== 'number' || !(remaining >= 0 && remaining <= 1)) return null;
    if (bucket.resetTime !== undefined && resetsAt === null) return null;

    const window = { usedPercent: (1 - remaining) * 100, resetsAt };
    if (bucket.window === '5h') fiveHour = window;
    else week = window;
  }

  return fiveHour && week ? { provider: 'gemini', fiveHour, week, plan: null, seenAt: now } : null;
}

const USER_STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

/**
 * 用户状态接口的返回里只取订阅名 `userStatus.userTier.name`（如「Google AI Pro」，R-018）。
 * 返回里还有邮箱等账号信息：只在这个函数里经过，不返回、不缓存、不进错误信息（C-007）。
 * 不是字符串、带 @、空的、超过 40 个字符的都当没读到。
 */
export function parseGeminiPlan(text: string): string | null {
  const tier = record(record(record(parseJson(text))?.userStatus)?.userTier);
  const name = tier?.name;
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  return trimmed.length > 0 && trimmed.length <= 40 && !trimmed.includes('@') ? trimmed : null;
}

type Hub = { port: number; token: string; mtimeMs: number };

/**
 * 找出可以发请求的 hub：pid 在运行、端口正被它监听、有令牌（沿用旧小窗审查后的双重校验）。
 * 上次成功的端口排最前，其余按 hub 文件新旧排。
 */
async function verifiedHubs(deps: GeminiDeps): Promise<{ hubs: Hub[]; hubDir: string } | { failure: SourceResult<never> }> {
  let servers: AntigravityServer[];
  try {
    servers = await deps.listServers();
  } catch {
    return { failure: failed('network') };
  }
  if (servers.length === 0) return { failure: failed('not-running') };

  const hubDir = resolve(deps.hubDir);
  const entries = await readdir(hubDir, { withFileTypes: true }).catch(() => []);
  const hubs: Hub[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^hub_\d+\.json$/.test(entry.name)) continue;
    try {
      await using file = await open(join(hubDir, entry.name), 'r');
      const hub = record(parseJson(await file.readFile('utf8')));
      const port = hub?.httpPort;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) continue;
      if (!servers.some((server) => server.pid === hub?.pid && server.listeningPorts.includes(port))) continue;
      const token = hub?.csrfToken;
      if (typeof token !== 'string' || token.length === 0) continue;

      const { mtimeMs } = await file.stat();
      hubs.push({ port, token, mtimeMs });
    } catch {
      // 损坏的 hub 不能提供连接信息，继续检查其他文件。
    }
  }
  if (hubs.length === 0) return { failure: failed('not-running', '未找到与运行中的 Antigravity 服务匹配的 hub 文件') };

  const lastPort = lastSuccessfulPorts.get(hubDir);
  hubs.sort((a, b) => Number(b.port === lastPort) - Number(a.port === lastPort) || b.mtimeMs - a.mtimeMs);
  return { hubs, hubDir };
}

function post(deps: GeminiDeps, hub: Hub, path: string) {
  // 走带白名单的请求函数（只许 127.0.0.1）
  const guarded = deps.http;
  return guarded.request({
    method: 'POST',
    url: `http://${HOST}:${hub.port}${path}`,
    headers: {
      'Content-Type': 'application/json',
      'X-Codeium-Csrf-Token': hub.token,
      'Connect-Protocol-Version': '1',
    },
    body: REQUEST_BODY,
    timeoutMs: 5_000,
  }, HOST);
}

/** 读 Gemini 额度。套餐另由 readGeminiPlan 读，互不拖累（第 03 轮审查第 1 轮第 2 条）。 */
export async function readGeminiQuota(deps: GeminiDeps, now: number): Promise<SourceResult<QuotaReading>> {
  const found = await verifiedHubs(deps);
  if ('failure' in found) return found.failure;

  let code: 'network' | 'bad-format' = 'network';
  for (const hub of found.hubs) {
    try {
      const reading = parseReading((await post(deps, hub, QUOTA_PATH)).text, now);
      if (reading) {
        lastSuccessfulPorts.set(found.hubDir, hub.port);
        return { reading, status: { ok: true } };
      }
      code = 'bad-format';
    } catch {
      // 这一端口没查到额度，继续试其余已核对归属的端口。
    }
  }
  return failed(code);
}

/**
 * 读 Gemini 的订阅名（R-018）：在已核对过归属的 127.0.0.1 端口上查用户状态，只取 userTier.name（C-007）。
 * 读不到返回 null。和额度各读各的：额度读不到时也能读套餐，查套餐慢也不推迟额度。
 */
export async function readGeminiPlan(deps: GeminiDeps): Promise<string | null> {
  const found = await verifiedHubs(deps);
  if ('failure' in found) return null;
  for (const hub of found.hubs) {
    try {
      const plan = parseGeminiPlan((await post(deps, hub, USER_STATUS_PATH)).text);
      if (plan) return plan;
    } catch {
      // 试下一个已核对的端口
    }
  }
  return null;
}
