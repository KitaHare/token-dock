import { basename } from 'node:path';
import { MIN_EVENT_TS } from '../event-time';
import type { FileCursor, UsageStore } from '../storage/usage-store';
import type { SessionInfo, UsageEvent } from '../types';
import { rolloutName } from './codex-rollouts';
import { sanitizeTitle } from './title';

export type LogTool = 'claude' | 'codex';
type LogObject = Record<string, unknown>;

const markers: Record<LogTool, string[]> = {
  claude: ['"assistant"', '"custom-title"'],
  codex: ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"'],
};

export function parseLogLine(tool: LogTool, line: Buffer): LogObject | null {
  if (!markers[tool].some((marker) => line.includes(marker))) return null;
  return object(JSON.parse(line.toString('utf8')));
}

function object(value: unknown): LogObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as LogObject : null;
}

function string(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ts = Date.parse(value);
  return ts >= MIN_EVENT_TS ? ts : null;
}

function tokens(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

interface LogDecoder {
  readonly lastEventTs: number | null;
  consume(row: LogObject): void;
  flush(): number;
  serialize(): string | null;
}

export function createLogDecoder(
  store: UsageStore, tool: LogTool, path: string, cursor: FileCursor | null, parentSessionId: string | null = null,
): LogDecoder {
  if (tool === 'claude') return new ClaudeDecoder(store, cursor?.lastEventTs ?? null, parentSessionId, basename(path, '.jsonl'));
  return new CodexDecoder(store, rolloutName(path), cursor);
}

class ClaudeDecoder implements LogDecoder {
  private events: UsageEvent[] = [];
  private sessions: SessionInfo[] = [];
  private readonly titles = new Map<string, string | null>();

  constructor(
    private readonly store: UsageStore,
    public lastEventTs: number | null,
    private readonly parentSessionId: string | null,
    private readonly fileSessionId: string,
  ) {}

  consume(row: LogObject): void {
    const explicitSessionId = string(row.sessionId);
    if (row.type === 'custom-title') {
      if (explicitSessionId !== null && typeof row.customTitle === 'string') {
        this.titles.set(explicitSessionId, sanitizeTitle(row.customTitle));
      }
      return;
    }
    if (row.type !== 'assistant') return;
    const sessionId = explicitSessionId ?? this.parentSessionId;
    if (sessionId === null) return;

    const message = object(row.message);
    const usage = object(message?.usage);
    const id = string(message?.id);
    const model = string(message?.model);
    const ts = timestamp(row.timestamp);
    if (!usage || !id || !model || model === '<synthetic>' || ts === null) return;

    const cacheCreation = object(usage.cache_creation);
    const cacheWrite = tokens(usage.cache_creation_input_tokens) ?? 0;
    const uncachedInput = tokens(usage.input_tokens) ?? 0;
    const cacheRead = tokens(usage.cache_read_input_tokens) ?? 0;
    this.events.push({
      tool: 'claude', key: `claude:${id}:${string(row.requestId) ?? ''}`, sessionId, ts, model,
      uncachedInput, cacheRead,
      cacheWrite5m: cacheCreation ? tokens(cacheCreation.ephemeral_5m_input_tokens) ?? 0 : cacheWrite,
      cacheWrite1h: tokens(cacheCreation?.ephemeral_1h_input_tokens) ?? 0,
      output: tokens(usage.output_tokens) ?? 0,
      reasoning: tokens(object(usage.output_tokens_details)?.thinking_tokens) ?? 0,
    });
    this.sessions.push({
      tool: 'claude', sessionId: this.parentSessionId === null ? sessionId : this.fileSessionId,
      parentSessionId: this.parentSessionId === null ? null : sessionId, title: null,
      firstTs: ts, lastTs: ts, lastModel: model,
      contextTokens: uncachedInput + cacheWrite + cacheRead, contextLimit: null,
    });
    this.lastEventTs = Math.max(this.lastEventTs ?? ts, ts);
  }

  flush(): number {
    const inserted = this.store.upsertEvents(this.events);
    for (const session of this.sessions) this.store.upsertSession(session);
    for (const [sessionId, title] of this.titles) {
      if (title === null) this.store.clearClaudeTitle(sessionId);
      else this.store.writeClaudeTitle(sessionId, title);
    }

    this.events = [];
    this.sessions = [];
    this.titles.clear();
    return inserted;
  }

  serialize(): null {
    return null;
  }
}

interface CodexState {
  sessionId: string | null;
  parentSessionId: string | null;
  firstTs: number | null;
  model: string | null;
  lastModel: string | null;
  contextTokens: number | null;
  contextLimit: number | null;
  hasRecords: boolean;
  baselineTotal: number | null;
  lastTotal: number | null;
}

class CodexDecoder implements LogDecoder {
  private readonly state: CodexState;
  private events: UsageEvent[] = [];
  private sessionChanged = false;
  lastEventTs: number | null;

  constructor(private readonly store: UsageStore, private readonly filename: string, cursor: FileCursor | null) {
    const saved = cursor?.state ? object(JSON.parse(cursor.state)) : null;
    this.state = {
      sessionId: string(saved?.sessionId),
      parentSessionId: string(saved?.parentSessionId),
      firstTs: typeof saved?.firstTs === 'number' ? saved.firstTs : null,
      model: string(saved?.model),
      lastModel: string(saved?.lastModel),
      contextTokens: tokens(saved?.contextTokens),
      contextLimit: tokens(saved?.contextLimit),
      hasRecords: saved?.hasRecords === true,
      baselineTotal: tokens(saved?.baselineTotal),
      lastTotal: tokens(saved?.lastTotal),
    };
    this.lastEventTs = cursor?.lastEventTs ?? null;
    this.checkSource();
  }

  consume(row: LogObject): void {
    const payload = object(row.payload);
    if (!payload) return;
    switch (row.type) {
      case 'session_meta': {
        const id = string(payload.id);
        if (id !== null && (this.state.sessionId === null || this.state.sessionId === id)) {
          this.state.sessionId = id;
          this.state.parentSessionId = string(payload.parent_thread_id);
          const ts = timestamp(row.timestamp);
          if (ts !== null) this.state.firstTs = Math.min(this.state.firstTs ?? ts, ts);
          this.sessionChanged = true;
          this.checkSource();
        }
        break;
      }
      case 'turn_context':
        this.state.model = string(payload.model) ?? this.state.model;
        break;
      case 'token_usage_record':
        this.consumeRecord(payload, timestamp(row.timestamp));
        break;
      case 'event_msg':
        if (payload.type === 'token_count') this.consumeCount(payload, timestamp(row.timestamp));
        break;
    }
  }

  private consumeRecord(payload: LogObject, ts: number | null): void {
    const responseId = string(payload.response_id);
    const usage = object(payload.usage);
    const sessionId = this.state.sessionId ?? string(payload.thread_id) ?? string(payload.session_id);
    if (!responseId || !usage || !sessionId || ts === null) return;

    this.state.sessionId = sessionId;
    this.preferRecords();
    this.addUsage(`codex:${responseId}`, sessionId, ts, usage);
  }

  private consumeCount(payload: LogObject, ts: number | null): void {
    const info = object(payload.info);
    const usage = object(info?.last_token_usage);
    const contextTokens = tokens(usage?.input_tokens);
    const contextLimit = tokens(info?.model_context_window);
    if (contextTokens !== null || contextLimit !== null) {
      this.state.contextTokens = contextTokens ?? this.state.contextTokens;
      this.state.contextLimit = contextLimit ?? this.state.contextLimit;
      this.sessionChanged = true;
    }

    const total = tokens(object(info?.total_token_usage)?.total_tokens);
    const sessionId = this.state.sessionId;
    if (this.state.hasRecords || sessionId === null || total === null
      || total === this.state.baselineTotal || total === this.state.lastTotal) {
      return;
    }
    if (this.state.parentSessionId !== null && this.state.baselineTotal === null && this.state.lastTotal === null) {
      // The first cumulative count in a subagent rollout is replayed from its parent.
      this.state.baselineTotal = total;
      return;
    }
    if (!usage || ts === null) return;
    this.state.lastTotal = total;
    this.addUsage(`codex:${sessionId}:${total}`, sessionId, ts, usage);
  }

  private addUsage(key: string, sessionId: string, ts: number, usage: LogObject): void {
    const model = this.state.model ?? 'unknown';
    const cached = tokens(usage.cached_input_tokens) ?? 0;
    this.events.push({
      tool: 'codex', key, sessionId: this.state.parentSessionId ?? sessionId, ts, model,
      uncachedInput: Math.max(0, (tokens(usage.input_tokens) ?? 0) - cached),
      cacheRead: cached, cacheWrite5m: tokens(usage.cache_write_input_tokens) ?? 0, cacheWrite1h: 0,
      output: tokens(usage.output_tokens) ?? 0,
      reasoning: tokens(usage.reasoning_output_tokens) ?? 0,
    });
    this.state.firstTs = Math.min(this.state.firstTs ?? ts, ts);
    if (this.lastEventTs === null || ts >= this.lastEventTs) {
      this.lastEventTs = ts;
      this.state.lastModel = model;
    }
    this.sessionChanged = true;
  }

  private source(sessionId: string): string {
    return JSON.stringify([this.filename, sessionId]);
  }

  private checkSource(): void {
    const { sessionId, hasRecords } = this.state;
    if (sessionId && !hasRecords && this.store.codexSourceHasRecords(this.source(sessionId))) {
      this.preferRecords();
    }
  }

  private preferRecords(): void {
    if (this.state.hasRecords) return;
    this.state.hasRecords = true;
    this.state.baselineTotal = null;
    this.state.lastTotal = null;
    this.state.lastModel = null;
    this.lastEventTs = null;
    this.events = [];
  }

  flush(): number {
    this.checkSource();
    const { sessionId, parentSessionId, firstTs, lastModel, contextTokens, contextLimit, hasRecords } = this.state;
    if (!sessionId || !this.sessionChanged) return 0;
    const inserted = this.store.writeCodexBatch(this.source(sessionId), {
      tool: 'codex', sessionId, parentSessionId, title: null, firstTs,
      lastTs: this.lastEventTs, lastModel, contextTokens, contextLimit,
    }, hasRecords, this.events);
    this.events = [];
    this.sessionChanged = false;
    return inserted;
  }

  serialize(): string {
    return JSON.stringify(this.state);
  }
}
