// Zed 编辑器自带 Agent 的对话：Zed 把每个对话存成 threads.db 里的一行（Windows 在 %LOCALAPPDATA%\Zed\threads，
// macOS 在 ~/Library/Application Support/Zed/threads，Linux 在 ~/.local/share/zed/threads）。
// 经 ACP 跑的外部 Agent（Codex、Claude Code、Antigravity）各自写自己的日志，已经由别的导入器读，这里只管 Zed 自己的 Agent。
//
// 一行的 data 是 zstd 压缩（或不压缩）的 JSON：有模型、标题、创建和更新时间、累计用量 cumulative_token_usage，
// 以及每轮最后一次请求的用量 request_token_usage；没有每次回复的时间。所以：
// - 用量取累计值；较早的 Zed 版本没记累计值时，退而取各轮最后一次请求之和（会偏少）。
// - 对话的累计用量比已经记下的多出来时，把多出来的部分记成一笔，时间取对话的更新时间。
//   第一次导入时每个对话一笔；之后在 Zed 里接着用，每次看到的增量各记一笔，日期也就分得开。
// - 已经记了多少直接按去重键前缀 zed:<对话 id>: 从用量表里加，不另存状态；新一笔的键带上已记的总数，重读也不会重复。
// 只取数字、模型名和标题（标题过隐私过滤），对话内容不入库。
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import type { UsageStore } from '../storage/usage-store';
import type { UsageEvent } from '../types';
import { antigravityFingerprint } from './antigravity';
import { sanitizeTitle } from './title';

export interface ZedThreadsOptions {
  store: UsageStore;
  /** threads.db 的路径。 */
  file: string;
  log?: (line: string) => void;
}

export interface ZedPollResult {
  /** 这次新记的用量笔数。 */
  inserted: number;
  activityChanged: boolean;
}

interface ThreadRow {
  id: string;
  summary: string | null;
  updatedAt: string;
  createdAt: string | null;
  parentId: string | null;
  dataType: string;
  data: Uint8Array;
}

interface ThreadUsage {
  uncachedInput: number;
  cacheWrite5m: number;
  cacheRead: number;
  output: number;
}

const modelNamePattern = /^[a-zA-Z0-9._:/-]{1,80}$/;
const tokenFields = ['uncachedInput', 'cacheWrite5m', 'cacheRead', 'output'] as const;

/** Zed 的时间是 RFC 3339，小数秒最多 9 位；JS 只认 3 位，多的截掉。 */
export function parseZedTime(text: string | null | undefined): number | null {
  if (!text) return null;
  const trimmed = text.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Zed 的 TokenUsage：input_tokens 不含缓存（Anthropic 口径），缓存写、缓存读另记。 */
function usageOf(value: unknown): ThreadUsage {
  const u = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    uncachedInput: count(u['input_tokens']),
    cacheWrite5m: count(u['cache_creation_input_tokens']),
    cacheRead: count(u['cache_read_input_tokens']),
    output: count(u['output_tokens']),
  };
}

function total(usage: ThreadUsage): number {
  return usage.uncachedInput + usage.cacheWrite5m + usage.cacheRead + usage.output;
}

/** zed.dev 是 Zed 自己的托管服务，模型名就是厂商的原名；其他（自己填的 Key、中转站）带上提供方，例如 deepseek/deepseek-v4-flash。 */
function modelName(value: unknown): string {
  const m = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  const provider = typeof m['provider'] === 'string' ? m['provider'] : '';
  const model = typeof m['model'] === 'string' ? m['model'] : '';
  const name = provider === 'zed.dev' || provider === '' ? model : `${provider}/${model}`;
  return modelNamePattern.test(name) ? name : 'zed-unknown';
}

/** 提取 Zed 对话里记录的接入通道/服务提供方（如 zed.dev、deepseek 等），不合法则忽略。 */
function channelName(value: unknown): string | null {
  const m = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  const provider = typeof m['provider'] === 'string' ? m['provider'].trim() : '';
  return provider && modelNamePattern.test(provider) ? provider : null;
}

/** 解出一个对话的模型、接入通道和用量；解不开的返回 null（跳过这一行）。 */
export function readThread(dataType: string, data: Uint8Array): { model: string; channel: string | null; usage: ThreadUsage } | null {
  let text: string;
  try {
    if (dataType === 'zstd') text = zstdDecompressSync(data).toString('utf8');
    else if (dataType === 'json') text = Buffer.from(data).toString('utf8');
    else return null;
  } catch {
    return null;
  }
  let thread: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') return null;
    thread = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  let usage = usageOf(thread['cumulative_token_usage']);
  if (total(usage) === 0) {
    const perRequest = thread['request_token_usage'];
    const sum: ThreadUsage = { uncachedInput: 0, cacheWrite5m: 0, cacheRead: 0, output: 0 };
    if (perRequest !== null && typeof perRequest === 'object') {
      for (const value of Object.values(perRequest)) {
        const one = usageOf(value);
        for (const field of tokenFields) sum[field] += one[field];
      }
    }
    usage = sum;
  }
  return { model: modelName(thread['model']), channel: channelName(thread['model']), usage };
}

export class ZedThreadsIngest {
  private lastPoll?: Promise<ZedPollResult>;

  constructor(private readonly options: ZedThreadsOptions) {}

  /** 定时和手动刷新排队读，后一次看得到前一次记下的用量。 */
  poll(): Promise<ZedPollResult> {
    const scan = () => this.scan();
    this.lastPoll = this.lastPoll ? this.lastPoll.then(scan, scan) : scan();
    return this.lastPoll;
  }

  private async scan(): Promise<ZedPollResult> {
    const result: ZedPollResult = { inserted: 0, activityChanged: false };
    const { store, file } = this.options;
    const fingerprint = await antigravityFingerprint(file);
    if (!fingerprint) return result;
    const fingerprintJson = JSON.stringify(fingerprint);
    const cursor = store.getCursor(file);
    let saved: { fingerprint?: string; updatedAt?: string } = {};
    try {
      saved = cursor?.state ? JSON.parse(cursor.state) as typeof saved : {};
    } catch {
      saved = {};
    }
    if (saved.fingerprint === fingerprintJson) return result;

    let rows: ThreadRow[];
    let parents: Map<string, string | null>;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 200; PRAGMA query_only = ON; BEGIN');
      const columns = new Set((db.prepare('PRAGMA table_info(threads)').all() as { name: string }[]).map(({ name }) => name));
      if (!['id', 'updated_at', 'data_type', 'data'].every((name) => columns.has(name))) {
        db.exec('COMMIT');
        return result;
      }
      const optional = (name: string) => (columns.has(name) ? name : 'NULL');
      // 更新时间相同的行也重读：同一时刻写入的另一个对话不能漏；记过的部分按键去重
      const since = typeof saved.updatedAt === 'string' ? saved.updatedAt : '';
      rows = (db.prepare(`
        SELECT id, ${optional('summary')} AS summary, updated_at AS updatedAt, ${optional('created_at')} AS createdAt,
          ${optional('parent_id')} AS parentId, data_type AS dataType, data
        FROM threads WHERE updated_at >= ? ORDER BY updated_at
      `).all(since) as unknown as ThreadRow[]);
      parents = new Map((db.prepare(`SELECT id, ${optional('parent_id')} AS parentId FROM threads`).all() as { id: string; parentId: string | null }[])
        .map(({ id, parentId }) => [id, parentId || null]));
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    // 子代理的对话归到最上面的那个对话（和 Claude、Codex 一样按根会话统计）
    const rootOf = (id: string): string => {
      let current = id;
      const seen = new Set<string>();
      for (let parent = parents.get(current); parent && !seen.has(parent); parent = parents.get(current)) {
        seen.add(current);
        current = parent;
      }
      return current;
    };

    let latestUpdated = typeof saved.updatedAt === 'string' ? saved.updatedAt : '';
    let lastEventTs = cursor?.lastEventTs ?? null;
    store.transaction(() => {
      for (const row of rows) {
        if (typeof row.id !== 'string' || typeof row.updatedAt !== 'string') continue;
        if (row.updatedAt > latestUpdated) latestUpdated = row.updatedAt;
        const updatedAt = parseZedTime(row.updatedAt);
        if (updatedAt === null || !(row.data instanceof Uint8Array)) continue;
        const thread = readThread(String(row.dataType), row.data);
        if (!thread) continue;

        const sessionId = rootOf(row.id);
        const prefix = `zed:${row.id}:`;
        const recorded = store.sumByKeyPrefix('zed', prefix);
        const delta: ThreadUsage = {
          uncachedInput: Math.max(0, thread.usage.uncachedInput - recorded.uncachedInput),
          cacheWrite5m: Math.max(0, thread.usage.cacheWrite5m - recorded.cacheWrite5m),
          cacheRead: Math.max(0, thread.usage.cacheRead - recorded.cacheRead),
          output: Math.max(0, thread.usage.output - recorded.output),
        };
        if (total(delta) > 0) {
          const event: UsageEvent = {
            tool: 'zed', key: `${prefix}${recorded.total}`, sessionId, ts: updatedAt, model: thread.model,
            ...delta, cacheWrite1h: 0, reasoning: 0, channel: thread.channel,
          };
          result.inserted += store.upsertEvents([event]);
          lastEventTs = Math.max(lastEventTs ?? -Infinity, updatedAt);
        }
        const createdAt = parseZedTime(row.createdAt);
        store.upsertSession({
          tool: 'zed', sessionId: row.id, parentSessionId: sessionId === row.id ? null : (parents.get(row.id) ?? null),
          title: typeof row.summary === 'string' ? sanitizeTitle(row.summary) : null,
          firstTs: createdAt !== null && createdAt <= updatedAt ? createdAt : updatedAt,
          lastTs: updatedAt, lastModel: thread.model, contextTokens: null, contextLimit: null,
        });
      }
      store.setCursor({
        path: file, tool: 'zed', headHash: createHash('sha256').update(fingerprintJson).digest('hex'),
        offset: 0, size: fingerprint.db.size, mtimeMs: fingerprint.db.mtimeMs,
        state: JSON.stringify({ fingerprint: fingerprintJson, updatedAt: latestUpdated }),
        lastEventTs: lastEventTs !== null && Number.isFinite(lastEventTs) ? lastEventTs : null,
      });
    });
    result.activityChanged = result.inserted > 0;
    if (result.inserted > 0) {
      try {
        this.options.log?.(`Zed：新记 ${result.inserted} 笔用量`);
      } catch {
        // 记日志出错不影响导入
      }
    }
    return result;
  }
}
