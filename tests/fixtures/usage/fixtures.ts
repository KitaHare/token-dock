import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const tempRoot = resolve(tmpdir());
const tempPrefix = 'tokendock-usage-';

export function makeTempDirectory(): string {
  return mkdtempSync(join(tempRoot, tempPrefix));
}

export function removeTempDirectory(path: string): void {
  if (dirname(resolve(path)) !== tempRoot || !basename(path).startsWith(tempPrefix)) {
    throw new Error('Refusing to remove a path outside the test directory');
  }
  rmSync(path, { recursive: true, force: true });
}

export const privateValues = {
  account: 'fake-private-account-id-a735',
  organization: 'fake-private-organization-id-888d',
  creator: 'fake-private-creator-user-a53b',
  email: 'private-fixture@example.test',
  cwd: 'fake-private-cwd-9e53',
  instructions: 'fake-private-instructions-1b32',
  content: 'fake-private-conversation-content-50ea',
};

export function jsonl(...rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

interface ClaudeOptions {
  model?: string;
  requestId?: string | null;
  usage?: Record<string, unknown>;
  content?: string;
}

export function claudeReply(timestamp: number, sessionId: string, id: string, options: ClaudeOptions = {}) {
  return {
    type: 'assistant',
    timestamp: new Date(timestamp).toISOString(),
    sessionId,
    requestId: options.requestId === undefined ? 'req_fake' : options.requestId,
    isSidechain: false,
    uuid: 'synthetic-line-id',
    message: {
      id,
      model: options.model ?? 'claude-fixture',
      usage: options.usage ?? {
        input_tokens: 2,
        cache_creation_input_tokens: 9,
        cache_read_input_tokens: 11,
        output_tokens: 13,
        output_tokens_details: { thinking_tokens: 3 },
        cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 },
      },
      content: [{ type: 'text', text: options.content ?? privateValues.content }],
    },
  };
}

interface CodexUsage {
  input_tokens: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

export function codexMeta(timestamp: number, id: string, parent: string | null = null) {
  return {
    timestamp: new Date(timestamp).toISOString(),
    type: 'session_meta',
    payload: {
      id,
      parent_thread_id: parent,
      source: parent === null ? 'vscode' : { subagent: { kind: 'fixture' } },
      creator_account_id: privateValues.account,
      creator_user_id: privateValues.creator,
      cwd: privateValues.cwd,
      base_instructions: privateValues.instructions,
    },
  };
}

export function codexTurn(timestamp: number, model: string) {
  return {
    timestamp: new Date(timestamp).toISOString(),
    type: 'turn_context',
    payload: { model, turn_id: 'turn-fake' },
  };
}

export function codexRecord(timestamp: number, thread: string, responseId: string, usage: CodexUsage) {
  return {
    timestamp: new Date(timestamp).toISOString(),
    type: 'token_usage_record',
    payload: {
      thread_id: thread, session_id: thread, turn_id: 'turn-fake', response_id: responseId, usage,
    },
  };
}

export function codexCount(timestamp: number, total: number, usage: CodexUsage, contextWindow = 475_000) {
  return {
    timestamp: new Date(timestamp).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: total },
        last_token_usage: usage,
        model_context_window: contextWindow,
      },
      rate_limits: { primary: { used_percent: 2, window_minutes: 300, resets_at: 1_795_558_470 } },
    },
  };
}