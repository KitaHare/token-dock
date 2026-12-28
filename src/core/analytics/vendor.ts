import type { UsageToolId } from '../../shared/contracts';
import { findVendor } from '../../shared/vendors';
import type { Tool } from '../types';

/**
 * 仪表盘「按厂商」先看模型名，不管用量来自哪个客户端。
 * 名字认不出时，Codex 的算 GPT、Antigravity 的算 Gemini、其他厂商自家客户端的算那一家（多是它们自己的内部名字），
 * Claude Code、Zed、DSH 可以接别家模型，算「其他」。
 */
export function usageToolId(tool: Tool, model: string): UsageToolId {
  const vendor = vendorOfModel(model);
  if (vendor !== 'other') return vendor;
  if (tool === 'antigravity') return 'gemini';
  return tool === 'claude' || tool === 'zed' || tool === 'dsh' ? 'other' : tool;
}

export function vendorOfModel(model: string): UsageToolId {
  return findVendor(model)?.id ?? 'other';
}
