// macOS 下为 GUI 启动的子进程补全 PATH：把可执行文件所在目录（仅绝对路径）与 Homebrew 常用目录拼到前面并去重。
// 纯路径函数，不导入 child_process。
import { dirname, isAbsolute } from 'node:path';

export const DARWIN_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'] as const;

export function darwinChildPath(executable: string, existingPath: string | undefined): string {
  const exeDir = isAbsolute(executable) ? [dirname(executable)] : [];
  const parts = [
    ...exeDir,
    ...DARWIN_BIN_DIRS,
    ...(existingPath ? existingPath.split(':').filter(Boolean) : []),
  ];
  return [...new Set(parts)].join(':');
}
