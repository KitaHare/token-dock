import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const sourceRoot = resolve(process.argv[2] ?? 'src');
const forbidden = [
  ['net', '.', 'fetch'],
  ['net', '.', 'request'],
  ['http', '.', 'request'],
  ['https', '.', 'request'],
  ['fetch', '('],
  ['new', 'WebSocket'],
  ['XMLHttpRequest'],
  ['EventSource'],
];
const networkModule = /^(['"`])(?:node:)?(?:https?|net)\1$/;
// 允许启动其他程序的文件：Codex 重置卡、Grok Build 额度（C-017）、Claude 额度插件（C-011）、macOS 核对 Antigravity 端口和查系统栏（osascript）、Windows / macOS 替换脚本（C-014）。
const processModule = /^(['"`])(?:node:)?child_process\1$/;
const PROCESS_ENTRIES = new Set(['main/core-host/codex-appserver.ts', 'main/core-host/grok-usage.ts', 'main/claude-plugin.ts', 'main/darwin/processes.ts', 'main/win32/updater.ts', 'main/darwin/updater.ts']);
const RELEASE_PAGE_ENTRY = 'main/update/open-release-page.ts';
const RELEASE_PAGE_CALL = "shell.openExternal('https://github.com/weit0529/token-dock/releases/latest')";

/** 联网白名单入口：只免联网检查；「启动其他程序」的检查照样做（审查第 2 轮第 7 条）。 */
const isNetworkEntry = (name) => name === 'core/net/guarded-fetch.ts' || name.startsWith('main/net/');

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const name = relative(sourceRoot, path).split(sep).join('/');
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (entry.isFile() && /\.tsx?$/.test(name)) yield path;
  }
}

function* codeTokens(source) {
  // 忽略注释，保留字符串为单个 token。模板字符串只有插值中的内容作为代码扫描。
  const token = /(?<trivia>\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$))|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*|./suy;
  const template = /(?:\\[\s\S]|[^`\\$]|\$(?!\{))*(?<end>`|\$\{|$)/y;
  const interpolationDepth = [];
  let templateStart = null;
  let offset = 0;

  while (offset < source.length) {
    if (templateStart !== null) {
      template.lastIndex = offset;
      const part = template.exec(source);
      if (!part || part.groups.end === '') return;
      offset = template.lastIndex;
      if (part.groups.end === '${') {
        interpolationDepth.push(0);
        yield { value: '${', index: offset - 2 };
      } else {
        yield { value: source.slice(templateStart, offset), index: templateStart };
      }
      templateStart = null;
      continue;
    }

    token.lastIndex = offset;
    const match = token.exec(source);
    offset = token.lastIndex;
    if (match.groups.trivia !== undefined) continue;

    const [value] = match;
    if (value === '`') {
      templateStart = match.index;
      continue;
    }
    const level = interpolationDepth.length - 1;
    if (level >= 0 && value === '{') interpolationDepth[level] += 1;
    if (level >= 0 && value === '}') {
      if (interpolationDepth[level] === 0) {
        interpolationDepth.pop();
        templateStart = offset;
      } else {
        interpolationDepth[level] -= 1;
      }
    }
    yield { value, index: match.index };
  }
}

function* violations(source, mayStartProcess = false) {
  const tokens = [...codeTokens(source)];
  for (let i = 0; i < tokens.length; i += 1) {
    const { value, index } = tokens[i];
    const pattern = forbidden.find((parts) => parts.every((part, n) => tokens[i + n]?.value === part));
    if (pattern) {
      yield index;
      i += pattern.length - 1;
      continue;
    }

    const prev = tokens[i - 1]?.value;
    const callee = tokens[i - 2]?.value;
    const isImport = prev === 'from' || prev === 'import' || (prev === '(' && (callee === 'import' || callee === 'require'));
    if (isImport && networkModule.test(value)) yield index;
    if (isImport && !mayStartProcess && processModule.test(value)) yield { index, kind: 'process' };
  }
}

// .tsx 里的 JSX 文案可能有英文撇号（Don't），上面的分词会把它当成字符串开头、吞掉后面的代码（审查第 2 轮第 9 条）。
// 所以 .tsx 再按原文扫一遍（不分字符串和注释）：界面代码里本来就不该出现这些写法，宁可多报。
const rawForbidden = /\bfetch\s*\(|\bnet\s*\.\s*(?:fetch|request)\b|\bhttps?\s*\.\s*request\b|\bnew\s+WebSocket\b|\bXMLHttpRequest\b|\bEventSource\b|['"`](?:node:)?(?:https?|net)['"`]/g;
function* rawViolations(source) {
  // 先把注释换成等长的空格（位置不变、行号对得上）：注释里提到 fetch( 不算违规，fetch /* 注释 */ ( 也照样查出来。
  // 行注释只认行首或空白后面的 //，不会把字符串里的 https:// 当注释（修 bug 分支审查第 1 轮第 7 条）
  const blank = (m) => m.replace(/[^\r\n]/g, ' ');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/[^\r\n]*/g, blank);
  for (const match of code.matchAll(rawForbidden)) yield match.index;
}

let passed = true;

// 隐私审计第 15 条：页面和样式里引用的外部资源（远程字体、脚本、图片、样式）。扫源码里的 .html、.css，
// 以及构建出的 out/renderer（npm run check 里这一步排在构建之后）。界面一律只许用包里的资源。
const remoteRef = /(?:\b(?:src|href|action|poster|srcset)\s*=\s*["']?\s*|url\(\s*["']?\s*|@import\s+(?:url\(\s*)?["']?\s*)(?:https?:|wss?:)?\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/gi;
// 审查第 1 轮第 7 条：JSX 属性（src="…"、src={'…'}、srcSet）和构建后 JS 里的属性（src:"…"）也查；srcset 逐项查
// 审查第 2 轮第 6 条：属性名带引号（"src":"…"）也查；TSX 内联样式、构建 JS 里的 url(…) 也查
const remoteProp = /["']?\b(?:src|href|srcSet|srcset|poster|action)["']?\s*(?:=\s*\{?|:)\s*["'`]\s*(?:https?:|wss?:)?\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/g;
// 复审派活单 22 改坏的第 4 条：只在样式属性的值里查 url(…)（帮助文字、注释里的示例不算），扫之前先去掉注释
const remoteCssUrl = /\b(?:background(?:-?image)?|mask(?:-?image)?|border-?image(?:-?source)?|list-?style(?:-?image)?|content|cursor)["']?\s*:\s*["'`]?[^"'`;\n]*?url\(\s*["'`]?\s*(?:https?:|wss?:)?\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/gi;
const withoutComments = (text) => {
  const blank = (m) => m.replace(/[^\r\n]/g, ' '); // 等长换成空格，行号不变
  return text.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/[^\r\n]*/g, blank).replace(/\{\/\*[\s\S]*?\*\/\}/g, blank);
};
const srcsetAttr = /\bsrc[sS]et\s*(?:=\s*\{?|:)\s*["'`]([^"'`]*)["'`]/g;
const remoteUrl = /^\s*(?:https?:|wss?:)?\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/i;
function* resourceFiles(dir, exts) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* resourceFiles(path, exts);
    else if (entry.isFile() && exts.test(entry.name)) yield path;
  }
}
function reportAt(file, text, index) {
  const line = text.slice(0, index).split(/\r\n|[\r\n]/).length;
  console.error(relative(process.cwd(), file).split(sep).join('/') + ':' + line + ' 引用了外部资源（界面只许用包里的资源）');
  passed = false;
}
const scans = [
  [sourceRoot, /\.(?:html|css|tsx|jsx)$/i],
  [resolve(sourceRoot, '..', 'out', 'renderer'), /\.(?:html|css|js)$/i],
];
for (const [dir, exts] of scans) {
  for (const file of resourceFiles(dir, exts)) {
    const text = readFileSync(file, 'utf8');
    const seen = new Set();
    const hit = (index) => { if (!seen.has(index)) { seen.add(index); reportAt(file, text, index); } };
    if (/\.(?:html|css)$/i.test(file)) for (const m of text.matchAll(remoteRef)) hit(m.index);
    else for (const m of withoutComments(text).matchAll(remoteCssUrl)) hit(m.index);
    for (const m of text.matchAll(remoteProp)) hit(m.index);
    for (const m of text.matchAll(srcsetAttr)) {
      if (m[1].split(',').some((candidate) => remoteUrl.test(candidate))) hit(m.index);
    }
  }
}

if (process.env.TOKENDOCK_UPDATE_TEST_BUILD !== '1') {
  for (const file of resourceFiles(resolve(sourceRoot, '..', 'out'), /./)) {
    if (!readFileSync(file).includes('TOKENDOCK_UPDATE_TEST_')) continue;
    console.error(relative(process.cwd(), file).split(sep).join('/') + ' 正式构建里有检查更新的测试开关');
    passed = false;
  }
}

for (const file of sourceFiles(sourceRoot)) {
  const source = readFileSync(file, 'utf8');
  const name = relative(sourceRoot, file).split(sep).join('/');
  const found = new Map();
  // 用系统浏览器联网只放行这个文件里的固定调用（C-014）。
  const externalCalls = [...source.matchAll(/\bopenExternal\b/g)];
  if (name === RELEASE_PAGE_ENTRY && externalCalls.length === 1) {
    const index = externalCalls[0].index;
    const start = index - 'shell.'.length;
    const tokens = [...codeTokens(source)];
    const shell = tokens.findIndex((token) => token.index === start && token.value === 'shell');
    if (shell < 0 || tokens[shell - 1]?.value === '.' || tokens[shell + 2]?.index !== index ||
        !source.startsWith(RELEASE_PAGE_CALL, start)) {
      found.set(index, 'openExternal 只许用固定的 Release 页地址字面量');
    }
  } else if (name === RELEASE_PAGE_ENTRY || externalCalls.length > 0) {
    found.set(externalCalls[0]?.index ?? 0, 'openExternal 只许在更新下载页入口出现一次');
    for (const { index } of externalCalls.slice(1)) found.set(index, 'openExternal 只许在更新下载页入口出现一次');
  }
  const networkEntry = isNetworkEntry(name);
  for (const v of violations(source, PROCESS_ENTRIES.has(name))) {
    if (typeof v !== 'number') found.set(v.index, '发现白名单入口外启动其他程序的代码（child_process）');
    else if (!networkEntry) found.set(v, '发现白名单入口外的联网代码');
  }
  if (file.endsWith('.tsx') && !networkEntry) for (const index of rawViolations(source)) found.set(index, found.get(index) ?? '发现白名单入口外的联网代码');
  for (const [index, what] of [...found].sort((a, b) => a[0] - b[0])) {
    const line = source.slice(0, index).split(/\r\n|[\r\n\u2028\u2029]/).length;
    console.error(relative(process.cwd(), file).split(sep).join('/') + ':' + line + ' ' + what);
    passed = false;
  }
}

if (passed) console.log('联网检查通过');
else process.exitCode = 1;
