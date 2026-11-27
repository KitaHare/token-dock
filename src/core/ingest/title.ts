// 会话标题入库前去掉隐私：任何字母表的邮箱、账号 / 组织 id、UUID（C-001）。导入器和库升级共用。
const privateTitleText = /(?<!\S)\S[^@\s]*@\S+\.\S+|\b(?:account|org(?:anization)?)[_-][\w-]+\b(?:\s*[:=]\s*\S+)?|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

/** 去掉隐私后截到 48 个字符；什么都不剩时返回 null（不存标题）。 */
export function sanitizeTitle(title: string): string | null {
  if (title.replace(privateTitleText, '').trim() === '') return null;
  const sanitized = Array.from(title.replace(privateTitleText, '…')).slice(0, 48).join('');
  return sanitized.trim() === '' ? null : sanitized;
}
