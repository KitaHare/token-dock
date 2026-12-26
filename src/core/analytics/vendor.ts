import type { UsageToolId } from '../../shared/contracts';
import type { Tool } from '../types';

/**
 * 仪表盘「按工具」按模型厂商分：Codex → GPT、Antigravity → Gemini。
 * Claude Code、Zed 和 DSH 按模型名归厂商，认不出的算「其他」。
 */
export function usageToolId(tool: Tool, model: string): UsageToolId {
  if (tool === 'codex') return 'codex';
  if (tool === 'antigravity') return 'gemini';
  return vendorOfModel(model);
}

export function vendorOfModel(model: string): UsageToolId {
  const name = model.toLowerCase();
  if (name.includes('deepseek')) return 'deepseek';
  if (/claude|anthropic/.test(name)) return 'claude';
  if (/gemini|gemma|google/.test(name)) return 'gemini';
  if (/(?:^|[/_.-])(?:gpt|o\d|codex|openai)/.test(name)) return 'codex';
  return 'other';
}
