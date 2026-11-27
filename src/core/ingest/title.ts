// 会话标题入库前去掉账号、令牌等隐私信息（C-001）。导入器和库升级共用。
const accountFieldWithSuffix = String.raw`(?:account|org(?:anization)?)[_-][\w-]+\b`;
const accountFieldWithOptionalId = String.raw`(?:[a-z0-9]+[_-])?(?:account|org(?:anization)?|tenant|user|customer|uid)(?:[_-]?id)?`;
const accountLabel = [
  String.raw`账号|帐号|账户|帐户|组织(?:id)?|用户名|用户id|邮箱|密码|令牌|密钥`,
  String.raw`\b(?:(?:account|org(?:anization)?|user)[\s_-]*id|user[\s_-]*name|email|password|passwd|token|secret|(?:api|access)[\s_-]*key)`,
].join('|');
const valueDelimiters = String.raw`\s,，、;；)）}\]`;
const accountValue = [
  String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)`,
  String.raw`'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)`,
  String.raw`\x60(?:[^\x60\\]|\\[\s\S])*(?:\x60|\\?$)`,
  String.raw`“[^”]*(?:”|$)|‘[^’]*(?:’|$)`,
  String.raw`[^${valueDelimiters}]+`,
].join('|');

const userDirectory = String.raw`(?:\b[a-z]:)?[\\/](?:users|home)[\\/]`;

const privateTitleText = new RegExp([
  // 已有的机器字段规则保留整段遮盖的行为，包括带引号的字段名。
  String.raw`(['"\x60]?)\b(?:${accountFieldWithSuffix}|${accountFieldWithOptionalId})\1\s*[:=]\s*(?:${accountValue})`,
  String.raw`(?<label>(?<labelQuote>['"\x60]?)(?:${accountLabel})\k<labelQuote>\s*[:：=]\s*)(?:${accountValue})(?:(?=(?<adjacentValueChar>[^${valueDelimiters}]))|)`,
  String.raw`\b${accountFieldWithSuffix}`,
  // 保留路径前的引号，遇到同种引号或路径分隔符时结束用户名。
  String.raw`(?<=(?<quote>['"\x60]))${userDirectory}(?:(?!\k<quote>)[^\\/])+`,
  // 路径到标题末尾时，空格也可能属于用户名。有后续分隔符时避免吞掉后面的账号字段。
  String.raw`(?<!['"\x60](?:[a-z]:)?)${userDirectory}(?:[^\\/]+$|[^\\/"\x60=:]+(?=[\\/])|[^\\/\s"\x60=:]+)`,
].join('|'), 'gi');

const tokenChars = String.raw`A-Za-z0-9_\-+/=`;
const tokenPatterns = [
  String.raw`(?<![${tokenChars}])(?=[${tokenChars}]*[A-Za-z])(?=[${tokenChars}]*[0-9])[${tokenChars}]{32,}`,
  String.raw`(?<![A-Za-z0-9])sk-(?:(?:proj|ant)-|(?!proj-|ant-))[A-Za-z0-9_-]{16,}`,
  String.raw`(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`,
  String.raw`(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9_-]+`,
  String.raw`(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`,
  String.raw`(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}`,
];
// 令牌后紧跟文字时，在省略号后留一个空格。
const privateJwt = /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]*={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*={0,2}(?:(?=([\p{L}\p{N}]))|)/gu;
const privateTokens = new RegExp(String.raw`(?:${tokenPatterns.join('|')})(?:(?=([\p{L}\p{N}]))|)`, 'gu');
const privateIdentifiers = /(?<!\S)\S[^@\s]*@\S+\.\S+|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const titleLimit = 48;
const clippedPrivateToken = /(?<![A-Za-z0-9])(?:(?:sk-|gh[pousr]_|github_pat_|xox[abprs]-|AIza)[A-Za-z0-9_-]+|(?:AKIA|ASIA)[A-Z0-9]{1,16}|eyJ[A-Za-z0-9_.=-]+)$/;

function redactTitle(title: string, replacement: string): string {
  const replaceToken = (_match: string, nextWordChar: string | undefined) =>
    replacement && nextWordChar ? replacement + ' ' : replacement;
  // 先处理字段和路径，避免先遮掉邮箱或令牌而截断带空格的值。
  return title
    .replace(privateTitleText, (_match, ...args: unknown[]) => {
      const { label, adjacentValueChar } = args.at(-1) as { label?: string; adjacentValueChar?: string };
      // 引号内的值被替换后，后接的说明文字仍应在值之外。
      const space = replacement && adjacentValueChar ? ' ' : '';
      return (label ?? '') + replacement + space;
    })
    // 完整 JWT 先单独遮盖，避免通用长串规则从 JWT= 开始吞掉首段。
    .replace(privateJwt, replaceToken)
    .replace(privateTokens, replaceToken)
    .replace(privateIdentifiers, replacement);
}

/** 去掉隐私后截到 48 个字符；什么都不剩时返回 null（不存标题）。 */
export function sanitizeTitle(title: string): string | null {
  // 截长可能让某个模式刚好落在标题末尾，再检查截短后的结果直到稳定。
  let text = title;
  for (;;) {
    if (redactTitle(text, '').trim() === '') return null;
    const sanitized = Array.from(redactTitle(text, '…')).slice(0, titleLimit).join('');
    if (sanitized === text) return sanitized;
    text = sanitized;
  }
}

/** 重洗已经入库的标题时，也遮盖可能被旧长度上限截断的令牌。 */
export function sanitizeStoredTitle(title: string): string | null {
  const redacted = Array.from(title).length === titleLimit ? title.replace(clippedPrivateToken, '…') : title;
  return sanitizeTitle(redacted);
}
