// macOS 下读取 DeepSeek API Key：
// 1. 优先读进程环境变量 DEEPSEEK_API_KEY（命令行/开发模式启动时有效）；
// 2. 其次读数据目录下的 deepseek.key（须为当前用户拥有的普通文件且权限为 0600，拒绝符号链接和组/他人可读权限）；
// 3. 最后兜底读取 DeepSeek 官方 Harness 的 ~/.dsh/.credentials.yaml（refs.DEEPSEEK_API_KEY）。
// Key 只在内存里用一下，不缓存、不写日志。
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readDshDeepSeekKey } from '../deepseek-key';

export function readDarwinDeepSeekKey(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
  dshHome?: string,
): string | null {
  const fromEnv = env['DEEPSEEK_API_KEY']?.trim();
  if (fromEnv) return fromEnv;
  const dir = dataDir || env['TOKENDOCK_DATA_DIR'] || join(homedir(), '.token-dock');
  const file = join(dir, 'deepseek.key');
  try {
    const st = lstatSync(file);
    if (st.isFile() && (st.mode & 0o077) === 0 && st.uid === process.getuid?.()) {
      const raw = readFileSync(file, 'utf8').trim();
      if (raw.length > 0) return raw;
    }
  } catch {
    // 无 deepseek.key 时继续兜底
  }
  const dshDir = dshHome ?? (dataDir ? env['DSH_HOME'] : undefined);
  if (dataDir && !dshDir) return null;
  return readDshDeepSeekKey(dshDir, env);
}
