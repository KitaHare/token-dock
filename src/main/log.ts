// ~/.token-dock/app.log：上限 2MB，满了改名成 app.log.1 再从头写。
// 不记 Key、令牌、对话内容、邮箱（第 01 轮 PLAN.md 2.2）——调用方只传自己写的固定中文和数字。
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export const LOG_LIMIT = 2 * 1024 * 1024;

let file: string | null = null;

export function initLog(path: string): void {
  file = path;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    // 建不了目录就不记日志
  }
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function log(line: string): void {
  if (!file) return;
  try {
    try {
      if (statSync(file).size > LOG_LIMIT) renameSync(file, `${file}.1`);
    } catch {
      // 文件还不存在
    }
    appendFileSync(file, `[${stamp()}] ${line}\n`, 'utf8');
  } catch {
    // 日志写不了不影响使用
  }
}
