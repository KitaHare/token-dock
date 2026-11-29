// macOS 下读取 DeepSeek API Key：
// 1. 优先读进程环境变量 DEEPSEEK_API_KEY（命令行/开发模式启动时有效）；
// 2. 其次读数据目录下的 deepseek.key（从 Finder / Spotlight 启动的 GUI 应用不会继承 ~/.zshrc 里的环境变量）。
// Key 只在内存里用一下，不缓存、不写日志。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function readDarwinDeepSeekKey(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): string | null {
  const fromEnv = env['DEEPSEEK_API_KEY']?.trim();
  if (fromEnv) return fromEnv;
  const dir = dataDir || env['TOKENDOCK_DATA_DIR'] || join(homedir(), '.token-dock');
  try {
    const raw = readFileSync(join(dir, 'deepseek.key'), 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}
