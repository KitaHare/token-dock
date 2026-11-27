// 会话标题入库前去掉隐私：任何字母表的邮箱、账号 / 组织 id、UUID（C-001）。导入器和库升级共用。
// 第 06 轮（审查第 1 轮第 4 条、Gemini 复核第 3 条）：账号类「字段=值」连值一起去掉（含驼峰、带前缀、user / tenant / customer / uid）；
// 路径里的系统用户名（C:\Users\名字、/Users/名字、/home/名字）也去掉。只认带 = 或 : 的写法，普通词不受影响
const privateTitleText = new RegExp([
  String.raw`(?<!\S)\S[^@\s]*@\S+\.\S+`,
  String.raw`\b(?:account|org(?:anization)?)[_-][\w-]+\b(?:\s*[:=]\s*\S+)?`,
  String.raw`\b(?:[a-z0-9]+[_-])?(?:account|org(?:anization)?|tenant|user|customer|uid)(?:[_-]?id)?\s*[:=]\s*\S+`,
  String.raw`(?:\b[a-z]:)?[\\/](?:users|home)[\\/][^\\/\s]+`,
  String.raw`\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b`,
].join('|'), 'gi');

/** 去掉隐私后截到 48 个字符；什么都不剩时返回 null（不存标题）。 */
export function sanitizeTitle(title: string): string | null {
  if (title.replace(privateTitleText, '').trim() === '') return null;
  const sanitized = Array.from(title.replace(privateTitleText, '…')).slice(0, 48).join('');
  return sanitized.trim() === '' ? null : sanitized;
}
