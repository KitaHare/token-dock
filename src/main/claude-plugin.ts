import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { parseJson, record } from '../core/providers/parse';
import type { ClaudeCodeKind, ClaudePluginInstallResult, ClaudePluginState } from '../shared/contracts';
import { log } from './log';

export const CLAUDE_QUOTA_PLUGIN = 'tokendock-quota';
export const CLAUDE_QUOTA_MARKETPLACE = 'weit0529/token-dock';

const MIN_INSTALL_VERSION = '2.1.292';
const CLAUDE_QUERY_TIMEOUT_MS = 30_000;
const OUTPUT_DRAIN_TIMEOUT_MS = 2_000;
const UNSAFE_CMD_PATH = /[%"^!&|<>]/;

export interface FoundClaudeCode {
  path: string;
  kind: ClaudeCodeKind;
}

function fileMtime(path: string): number | null {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

const DESKTOP_PACKAGE_NAMES = ['Claude_pzs8sxrjxfjjc', 'AnthropicPBC.Claude_fnn82j28hfe8t'];

function desktopClaudeRoots(
  appData: string | undefined,
  localAppData: string | undefined,
  posixHome: string | undefined,
  platform: NodeJS.Platform,
): string[] {
  const roots: string[] = [];
  if (localAppData) {
    for (const name of DESKTOP_PACKAGE_NAMES) {
      roots.push(resolve(localAppData, 'Claude-Data', name.toLowerCase(), 'claude-code'));
    }
    roots.push(resolve(localAppData, 'Claude-Data', 'claude-code'));
  }
  if (appData) roots.push(resolve(appData, 'Claude', 'claude-code'));
  if (localAppData) {
    for (const name of DESKTOP_PACKAGE_NAMES) {
      roots.push(resolve(localAppData, 'Packages', name, 'LocalCache', 'Roaming', 'Claude', 'claude-code'));
    }
  }
  if (platform === 'darwin' && posixHome) {
    roots.push(resolve(posixHome, 'Library', 'Application Support', 'Claude', 'claude-code'));
  }
  return roots;
}

function directories(root: string): string[] | null {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
  } catch {
    return null;
  }
}

function findDesktopClaude(roots: string[], platform: NodeJS.Platform): FoundClaudeCode | null {
  const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
  const versions = roots.flatMap((root) => (directories(root) ?? [])
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .map((version) => ({ version, base: join(root, version) })));
  // 稳定排序让同版本保留根目录顺序，修改时间也相同时就保留先找到的程序。
  versions.sort((a, b) => compareVersions(b.version, a.version));

  let newest: { path: string; mtime: number; version: string } | null = null;
  for (const { version, base } of versions) {
    if (newest && compareVersions(version, newest.version) !== 0) break;
    const subdirs = directories(base);
    if (subdirs === null) continue;
    const bins = [base, ...subdirs.map((name) => join(base, name))];
    for (const dir of bins) {
      const candidates = platform === 'win32'
        ? [join(dir, 'claude.exe')]
        : [join(dir, 'claude.exe'), join(dir, 'claude.app', 'Contents', 'MacOS', 'claude'), join(dir, 'claude')];
      for (const path of candidates) {
        const mtime = fileMtime(path);
        if (mtime !== null && (!newest || mtime > newest.mtime)) newest = { path, mtime, version };
      }
    }
  }
  return newest ? { path: newest.path, kind: 'desktop' } : null;
}

function isBatchFile(path: string): boolean {
  return extname(path).toLowerCase() === '.cmd';
}

function isInside(root: string, target: string): boolean {
  const location = relative(root, target);
  return location !== '..' && !location.startsWith(`..${sep}`) && !isAbsolute(location);
}

const DARWIN_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

function darwinChildPath(executable: string, existingPath: string | undefined): string {
  const exeDir = isAbsolute(executable) ? [dirname(executable)] : [];
  const parts = [
    ...exeDir,
    ...DARWIN_BIN_DIRS,
    ...(existingPath ? existingPath.split(':').filter(Boolean) : []),
  ];
  return [...new Set(parts)].join(':');
}

/** 先查 PATH、官方安装和 npm 的目录。桌面版迁移后旧位置可能残留旧版本，需合并所有位置比较版本。 */
export function findClaudeCode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  darwinBinDirs?: readonly string[],
): FoundClaudeCode | null {
  const winHome = env['USERPROFILE'];
  const posixHome = env['HOME'];
  const appData = env['APPDATA'];
  const desktopRoots = desktopClaudeRoots(appData, env['LOCALAPPDATA'], posixHome, platform);
  const pathVar = env['PATH'] ?? env['Path'] ?? '';
  const candidates = pathVar.split(delimiter).flatMap((entry) => {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) return [];
    return platform === 'win32'
      ? [resolve(dir, 'claude.exe'), resolve(dir, 'claude.cmd')]
      : [resolve(dir, 'claude.exe'), resolve(dir, 'claude.cmd'), resolve(dir, 'claude')];
  });
  if (winHome) candidates.push(resolve(winHome, '.local', 'bin', 'claude.exe'));
  if (appData) candidates.push(resolve(appData, 'npm', 'claude.cmd'));
  if (platform === 'darwin') {
    if (posixHome) candidates.push(resolve(posixHome, '.local', 'bin', 'claude'));
    // 仅在显式注入或存在用户环境时扫描 Homebrew/本地常用目录，空 env ({}) 不扫本机
    const extraDirs = darwinBinDirs ?? (posixHome || pathVar ? DARWIN_BIN_DIRS : []);
    for (const dir of extraDirs) candidates.push(resolve(dir, 'claude'));
  }

  for (const path of candidates) {
    if (isBatchFile(path) && UNSAFE_CMD_PATH.test(path)) continue;
    if (fileMtime(path) === null) continue;
    const inDesktop = desktopRoots.some((root) => isInside(root, path));
    return { path, kind: inDesktop ? 'desktop' : 'external' };
  }
  return findDesktopClaude(desktopRoots, platform);
}

const CLAUDE_ENV_NAMES = new Set([
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'LANG', 'LC_ALL', 'TZ',
]);
const WINDOWS_CLAUDE_ENV_NAMES = new Set([...CLAUDE_ENV_NAMES].map((name) => name.toUpperCase()));
const CREDENTIAL_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION/i;

export function claudeCodeEnv(parent: NodeJS.ProcessEnv, platform: NodeJS.Platform, executable?: string): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  const allowed = windows ? WINDOWS_CLAUDE_ENV_NAMES : CLAUDE_ENV_NAMES;
  const env: NodeJS.ProcessEnv = Object.create(null);
  // 阻止 Node 自动把父进程的覆盖率目录加回子进程环境。
  Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  for (const name of Object.keys(parent)) {
    if (allowed.has(windows ? name.toUpperCase() : name) && !CREDENTIAL_ENV_NAME.test(name)) env[name] = parent[name];
  }
  if (windows) {
    env['NoDefaultCurrentDirectoryInExePath'] = '1';
    // 防止 libuv 从原生进程环境补回三项账号信息。
    env['LOGONSERVER'] = '';
    env['USERDOMAIN'] = '';
    env['USERNAME'] = '';
  } else if (platform === 'darwin' && executable) {
    // 从 Finder / Spotlight 启动的 GUI 应用 PATH 缺少 Homebrew/npm 路径，补齐以便 #!/usr/bin/env node 找到 node
    env['PATH'] = darwinChildPath(executable, env['PATH']);
  }
  env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1';
  return env;
}

function windowsSystemExecutable(name: string): string {
  const root = [process.env['SystemRoot'], process.env['windir']].find((path) => path && win32.isAbsolute(path));
  return win32.join(root ?? 'C:\\Windows', 'System32', name);
}

async function stopProcessTree(child: ChildProcess, env: NodeJS.ProcessEnv): Promise<void> {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, 'SIGKILL');
      return;
    }
    const taskkill = windowsSystemExecutable('taskkill.exe');
    const killed = await new Promise<boolean>((done) => {
      const killer = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { env, windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => done(false));
      killer.once('close', (code) => done(code === 0));
    });
    if (killed) return;
  } catch {
    // 系统无法结束进程树时，仍尝试结束直接启动的进程。
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 进程可能已经退出。
  }
}

type CompletedRun =
  | { type: 'spawn-error' }
  | { type: 'exit'; code: number | null; stdout: string; stderr: string };
type ClaudeRun = CompletedRun | { type: 'timeout' };

function claudeWorkingDirectory(): string | undefined {
  if (process.platform !== 'win32') return homedir();
  const profile = process.env['USERPROFILE'];
  if (profile && isAbsolute(profile)) return profile;
  // Windows 上 homedir() 会优先使用 USERPROFILE，回退时直接向系统查询。
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
}

function runClaude(found: FoundClaudeCode, args: string[], timeoutMs: number): Promise<ClaudeRun> {
  const windows = process.platform === 'win32';
  const batch = isBatchFile(found.path);
  if (batch && UNSAFE_CMD_PATH.test(found.path)) return Promise.resolve({ type: 'spawn-error' });
  const env = claudeCodeEnv(process.env, process.platform, found.path);
  const exe = batch ? windowsSystemExecutable('cmd.exe') : found.path;
  // cmd 的 /s 去掉最外层引号，里面的引号保留带空格的路径；参数均为固定字面量。
  const commandArgs = batch ? ['/d', '/s', '/c', `""${found.path}" ${args.join(' ')}"`] : args;
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      const cwd = claudeWorkingDirectory();
      if (!cwd || !isAbsolute(cwd)) {
        done({ type: 'spawn-error' });
        return;
      }
      child = spawn(exe, commandArgs, {
        cwd, env, windowsHide: true, windowsVerbatimArguments: batch,
        stdio: ['ignore', 'pipe', 'pipe'], detached: !windows,
      });
    } catch {
      done({ type: 'spawn-error' });
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const finish = (result: ClaudeRun | Promise<ClaudeRun>) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(result);
    };
    child.on('error', () => finish({ type: 'spawn-error' }));
    const { stdout: output, stderr: errors } = child;
    if (!output || !errors) {
      output?.destroy();
      errors?.destroy();
      finish({ type: 'spawn-error' });
      return;
    }

    const destroyOutput = () => {
      output.destroy();
      errors.destroy();
    };
    let stdout = '';
    let stderr = '';
    const finishExit = (code: number | null) => finish({ type: 'exit', code, stdout, stderr });
    timer = setTimeout(() => {
      finish(stopProcessTree(child, env).then((): ClaudeRun => {
        destroyOutput();
        return { type: 'timeout' };
      }));
    }, timeoutMs);
    // CLI 已退出时，后代仍可能占着输出管道。只再等两秒收尾。
    child.once('exit', (code) => {
      if (finished) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        destroyOutput();
        finishExit(code);
      }, OUTPUT_DRAIN_TIMEOUT_MS);
    });
    child.once('close', finishExit);
    output.setEncoding('utf8').on('data', (part: string) => { stdout += part; });
    errors.setEncoding('utf8').on('data', (part: string) => { stderr += part; });
  });
}

const USER_HOME_PATH = /(?:\b[a-z]:)?[\\/]+(?:users|home)[\\/]+(?:[^\\/\r\n"'<>:]+(?=[\\/])|[^\\/\s"'<>:,;)\]}]+)/gi;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const MAX_DETAIL_LENGTH = 200;
const PRIVATE_DETAIL_FIELDS = 'user_id|userId|account|accountId|email|password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|secret|session|bearer';
const PRIVATE_HEADER_FIELDS = 'cookie|set-cookie|authorization|proxy-authorization';
const QUOTED_PRIVATE_DETAIL_VALUE = [
  String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)`,
  String.raw`'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)`,
  String.raw`\x60(?:[^\x60\\]|\\[\s\S])*(?:\x60|\\?$)`,
].join('|');
const LABELED_PRIVATE_DETAIL = new RegExp(
  [
    String.raw`(?<![\w-])(?<header>(?<headerQuote>['"\x60]?)(?:${PRIVATE_HEADER_FIELDS})\k<headerQuote>[^\S\r\n]*[:=][^\S\r\n]*)(?:${QUOTED_PRIVATE_DETAIL_VALUE}|[^\r\n]+)`,
    String.raw`(?<![\w-])(?<label>(?<quote>['"\x60]?)(?:${PRIVATE_DETAIL_FIELDS})\k<quote>\s*[:=]\s*)(?:(?:bearer|basic)[^\S\r\n]+)?(?:${QUOTED_PRIVATE_DETAIL_VALUE}|[^\s,，、;；)）}\]]+)`,
  ].join('|'),
  'gi',
);
// 采用会话标题清洗里的常见令牌形状，以及同时含字母和数字的长串。
const KNOWN_TOKEN = /(?<![A-Za-z0-9])(?:eyJ[A-Za-z0-9_-]*={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*={0,2}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9_-]+|A[KS]IA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,})/g;
const LONG_TOKEN = /(?<![A-Za-z0-9_+/-])(?=[A-Za-z0-9_+/-]*[A-Za-z])(?=[A-Za-z0-9_+/-]*[0-9])[A-Za-z0-9_+/-]{32,}={0,2}/g;

function cleanDetail(value: string, maxLength = MAX_DETAIL_LENGTH): string {
  const { USERPROFILE, HOME, HOMEDRIVE, HOMEPATH } = process.env;
  const homes = [
    claudeWorkingDirectory(), USERPROFILE, HOME, HOMEDRIVE && HOMEPATH ? HOMEDRIVE + HOMEPATH : undefined, homedir(),
  ];
  let text = stripVTControlCharacters(value).replace(LABELED_PRIVATE_DETAIL, '$<header>$<label><已遮>');
  for (const home of homes) {
    const path = home?.replace(/[\\/]+$/, '');
    if (!path) continue;
    const escaped = path.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]+');
    text = text.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), '~');
  }
  text = text
    .replace(USER_HOME_PATH, '~')
    .replace(EMAIL, '<邮箱>')
    .replace(KNOWN_TOKEN, '<令牌>')
    .replace(LONG_TOKEN, '<令牌>')
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .trim();
  return Array.from(text).slice(0, maxLength).join('');
}

function lastLine(text: string): string {
  return text.trimEnd().split(/[\r\n]/).at(-1)?.trim() ?? '';
}

function failureDetail(result: CompletedRun): string {
  if (result.type === 'spawn-error') return '无法启动 Claude Code';
  const data = record(parseJson(lastLine(result.stdout)));
  const fields = [data?.error, record(data?.error)?.message, data?.message, data?.detail, data?.reason];
  const message = fields.find((value): value is string => typeof value === 'string' && value.trim() !== '');
  const fallback = result.code === null ? 'Claude Code 提前退出' : `Claude Code 退出（代码 ${result.code}）`;
  return cleanDetail(message ?? lastLine(result.stderr)) || fallback;
}

type PluginStatus = 'missing' | 'disabled' | 'enabled';
type ClaudePluginList = { tokendock: PluginStatus; loadError?: unknown } | { detail: string };

function pluginLoadErrorDetail(error: unknown, prefix: string, suffix: string): string {
  const message = typeof error === 'string' ? error : record(error)?.message;
  const detail = cleanDetail(typeof message === 'string' ? message : '', MAX_DETAIL_LENGTH - prefix.length - suffix.length);
  return `${prefix}${detail || '未提供错误说明'}${suffix}`;
}

async function listClaudePlugins(found: FoundClaudeCode, timeoutMs = CLAUDE_QUERY_TIMEOUT_MS): Promise<ClaudePluginList> {
  const result = await runClaude(found, ['plugin', 'list', '--json'], timeoutMs);
  if (result.type === 'timeout') return { detail: '查询 Claude Code 插件超时' };
  if (result.type !== 'exit' || result.code !== 0) {
    return { detail: failureDetail(result) };
  }

  const start = result.stdout.indexOf('[');
  const plugins = start === -1 ? null : parseJson(result.stdout.slice(start));
  if (!Array.isArray(plugins)) return { detail: 'Claude Code 插件列表格式无效' };
  let tokendock: PluginStatus = 'missing';
  let loadError: unknown;
  for (const item of plugins) {
    const plugin = record(item);
    if (typeof plugin?.id !== 'string' || !plugin.id.startsWith(`${CLAUDE_QUOTA_PLUGIN}@`)) continue;
    const { errors, scope, enabled } = plugin;
    if (scope !== undefined && scope !== 'user') continue;
    if (Array.isArray(errors) && errors.length > 0) {
      if (loadError === undefined) loadError = errors[0];
      continue;
    }
    if (errors !== undefined && !Array.isArray(errors)) continue;
    if (tokendock !== 'enabled') tokendock = enabled === false ? 'disabled' : 'enabled';
  }
  return { tokendock, loadError };
}

export async function readClaudePluginState(
  found: FoundClaudeCode | null = findClaudeCode(),
  timeoutMs = CLAUDE_QUERY_TIMEOUT_MS,
): Promise<ClaudePluginState> {
  if (!found) return { state: 'no-claude' };
  const claude = found.kind;
  const plugins = await listClaudePlugins(found, timeoutMs);
  if ('detail' in plugins) return { state: 'unknown', claude, detail: plugins.detail };
  if (plugins.tokendock === 'enabled') return { state: 'installed', claude };
  if (plugins.loadError !== undefined) {
    return {
      state: 'unknown', claude,
      detail: pluginLoadErrorDetail(plugins.loadError, '插件装了但加载出错：', '，可以点「安装」重装'),
    };
  }
  return { state: 'not-installed', claude };
}

async function installWithClaude(claude: FoundClaudeCode, timeoutMs: number): Promise<ClaudePluginInstallResult> {
  const versionRun = await runClaude(claude, ['--version'], CLAUDE_QUERY_TIMEOUT_MS);
  const version = versionRun.type === 'exit' && versionRun.code === 0
    ? /^\d+\.\d+\.\d+/.exec(versionRun.stdout.trimStart())?.[0]
    : undefined;
  if (version && version.localeCompare(MIN_INSTALL_VERSION, 'en', { numeric: true }) < 0) {
    return {
      ok: false, reason: 'failed',
      detail: cleanDetail(`Claude Code 版本太旧（现在是 ${version}，要 ${MIN_INSTALL_VERSION} 或更新），先升级 Claude Code 再装`),
    };
  }

  const args = ['plugin', 'install', CLAUDE_QUOTA_PLUGIN, '--marketplace', CLAUDE_QUOTA_MARKETPLACE, '--scope', 'user', '--json'];
  const result = await runClaude(claude, args, timeoutMs);
  if (result.type === 'timeout') {
    return { ok: false, reason: 'timeout', detail: 'Claude Code 安装插件超过 3 分钟没有完成' };
  }
  if (result.type !== 'exit' || result.code !== 0) {
    return { ok: false, reason: 'failed', detail: failureDetail(result) };
  }

  let plugins = await listClaudePlugins(claude);
  if ('tokendock' in plugins && plugins.tokendock === 'disabled') {
    await runClaude(claude, ['plugin', 'enable', `${CLAUDE_QUOTA_PLUGIN}@token-dock`, '--scope', 'user'], CLAUDE_QUERY_TIMEOUT_MS);
    plugins = await listClaudePlugins(claude);
  }
  if ('tokendock' in plugins) {
    if (plugins.tokendock === 'enabled') return { ok: true, claude: claude.kind };
    if (plugins.loadError !== undefined) {
      return {
        ok: false, reason: 'failed',
        detail: pluginLoadErrorDetail(plugins.loadError, '插件装了，但加载还是出错：', '；请到 Claude Code 的插件管理里处理'),
      };
    }
  }
  return { ok: false, reason: 'failed', detail: '插件装上了，但没能启用；请在 Claude Code 的插件管理里启用 tokendock-quota' };
}

let installing: Promise<ClaudePluginInstallResult> | null = null;

export function installClaudeQuotaPlugin(found?: FoundClaudeCode | null, timeoutMs = 180_000): Promise<ClaudePluginInstallResult> {
  if (installing) return installing;
  const claude = found === undefined ? findClaudeCode() : found;
  if (!claude) {
    log('Claude 额度插件：安装失败（没找到 Claude Code）');
    return Promise.resolve({ ok: false, reason: 'no-claude', detail: '没找到 Claude Code' });
  }
  installing = installWithClaude(claude, timeoutMs).then((result) => {
    if (result.ok) {
      log(claude.kind === 'desktop'
        ? 'Claude 额度插件：安装成功（桌面版内置的 Claude Code）'
        : 'Claude 额度插件：安装成功（外装的 Claude Code）');
    } else {
      log(`Claude 额度插件：安装失败（${result.reason}）`);
    }
    return result;
  }).finally(() => { installing = null; });
  return installing;
}
