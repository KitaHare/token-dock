import type { UsageToolId } from '../../shared/contracts';
import { findVendor } from '../../shared/vendors';
import type { Tool } from '../types';

/**
 * 仪表盘「按厂商」先看模型名，不管用量来自哪个客户端。
 * 名字认不出时，Codex 的算 GPT、Antigravity 的算 Gemini、Grok Build 的算 Grok（多是它们自己的内部名字），其余算「其他」。
 */
export function usageToolId(tool: Tool, model: string): UsageToolId {
  const vendor = vendorOfModel(model);
  if (vendor !== 'other') return vendor;
  if (tool === 'codex' || tool === 'grok') return tool;
  return tool === 'antigravity' ? 'gemini' : 'other';
}

export function vendorOfModel(model: string): UsageToolId {
  return findVendor(model)?.id ?? 'other';
}
