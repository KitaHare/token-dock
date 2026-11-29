// 平台分发层（数据核心进程用）：按操作系统选择 Antigravity 进程探测和 DeepSeek Key 读取实现。
import type { AntigravityServer } from '../core/providers/antigravity';
import { readDarwinDeepSeekKey } from './darwin/deepseek-key';
import { listAntigravityServers as listDarwinServers } from './darwin/processes';
import { listAntigravityServers as listWin32Servers } from './win32/processes';
import { readDeepSeekKey as readWin32DeepSeekKey } from './win32/registry';

export async function listAntigravityServers(): Promise<AntigravityServer[]> {
  if (process.platform === 'win32') return listWin32Servers();
  if (process.platform === 'darwin') return listDarwinServers();
  return [];
}

export function readDeepSeekKey(): string | null {
  if (process.platform === 'win32') return readWin32DeepSeekKey();
  if (process.platform === 'darwin') return readDarwinDeepSeekKey();
  return process.env['DEEPSEEK_API_KEY']?.trim() || null;
}
