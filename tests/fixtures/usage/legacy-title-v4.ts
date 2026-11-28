// 原样保留 6d82f29 的清洗函数，用来生成合成的旧标题。
// 会话标题入库前去掉隐私：任何字母表的邮箱、账号 / 组织 id、UUID（C-001）。导入器和库升级共用。
const accountFieldWithSuffix = String.raw`(?:account|org(?:anization)?)[_-][\w-]+\b`;
const accountFieldWithOptionalId = String.raw`(?:[a-z0-9]+[_-])?(?:account|org(?:anization)?|tenant|user|customer|uid)(?:[_-]?id)?`;
const accountValue = [
  String.raw`"(?:[^"\\]|\\[\s\S])*"`,
  String.raw`'(?:[^'\\]|\\[\s\S])*'`,
  String.raw`\x60(?:[^\x60\\]|\\[\s\S])*\x60`,
  String.raw`[^\s,}\]]+`,
].join('|');

const userDirectory = String.raw`(?:\b[a-z]:)?[\\/](?:users|home)[\\/]`;

const privateTitleText = new RegExp([
  String.raw`(['"\x60]?)\b(?:${accountFieldWithSuffix}|${accountFieldWithOptionalId})\1\s*[:=]\s*(?:${accountValue})`,
  String.raw`\b${accountFieldWithSuffix}`,
  // 保留路径前的引号，遇到同种引号或路径分隔符时结束用户名。
  String.raw`(?<=(?<quote>['"\x60]))${userDirectory}(?:(?!\k<quote>)[^\\/])+`,
  // 没有外层引号时撇号属于用户名，有后续路径分隔符时也允许空格。
  // 排除 = 和 :，以免用户名匹配吞掉后续账号字段。
  String.raw`(?<!['"\x60](?:[a-z]:)?)${userDirectory}(?:[^\\/"\x60=:]+(?=[\\/])|[^\\/\s"\x60=:]+)`,
].join('|'), 'gi');

// 账号字段和路径先整段清洗，邮箱匹配才不会截断里面带空格的值。
const privateIdentifiers = /(?<!\S)\S[^@\s]*@\S+\.\S+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

/** 去掉隐私后截到 48 个字符；什么都不剩时返回 null（不存标题）。 */
export function sanitizeTitle(title: string): string | null {
  const redact = (replacement: string) => title.replace(privateTitleText, replacement).replace(privateIdentifiers, replacement);
  if (redact('').trim() === '') return null;
  const sanitized = Array.from(redact('…')).slice(0, 48).join('');
  return sanitized.trim() === '' ? null : sanitized;
}
