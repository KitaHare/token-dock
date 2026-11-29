// 问本机 Codex 要额度（第 05 轮 plan/05-reset-count/PLAN.md 2.2；实测 evidence/round-05/spike-reset-credits.md）。
// 启动 Codex 应用自带的 `codex.exe app-server`，走 JSON-RPC：initialize → initialized → account/rateLimits/read，拿到就关掉进程。
// 登录和联网都是 Codex 自己做的：这里不读 auth.json、不碰令牌，不开会话（Codex 应用里不会多出对话）。
// 返回值原样交给 parseCodexResetCredits，只取重置卡的张数和过期时间；整个返回值不写日志、不存。
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 30_000;
const CODEX_ENV_NAMES = new Set([
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'PATHEXT', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
  'CODEX_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'LANG', 'LC_ALL', 'TZ',
]);
const WINDOWS_CODEX_ENV_NAMES = new Set([...CODEX_ENV_NAMES].map((name) => name.toUpperCase()));
const CREDENTIAL_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION/i;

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

export function codexAppServerEnv(parent: NodeJS.ProcessEnv, platform: NodeJS.Platform, executable?: string): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  const allowed = windows ? WINDOWS_CODEX_ENV_NAMES : CODEX_ENV_NAMES;
  const env: NodeJS.ProcessEnv = Object.create(null);
  // Node 默认会把覆盖率目录注入显式的 env。保留 undefined 的自有属性可阻止注入，子进程不会收到此变量。
  Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  for (const name of Object.keys(parent)) {
    if (allowed.has(windows ? name.toUpperCase() : name) && !CREDENTIAL_ENV_NAME.test(name)) env[name] = parent[name];
  }
  if (windows) {
    // 有意的白名单例外：Windows 上显式传空值，防止 libuv 从原生进程环境补回这三项账号信息。
    env['LOGONSERVER'] = '';
    env['USERDOMAIN'] = '';
    env['USERNAME'] = '';
  } else if (platform === 'darwin' && executable) {
    // 从 Finder / Spotlight 启动的 GUI 应用 PATH 缺少 Homebrew/npm 路径，补齐以便 #!/usr/bin/env node 找到 node
    env['PATH'] = darwinChildPath(executable, env['PATH']);
  }
  return env;
}

const DARWIN_BUNDLE_REL_PATHS = [
  join('ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'),
  join('ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
  join('Codex.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'),
  join('Codex.app', 'Contents', 'Resources', 'codex'),
];

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findDarwinCodex(env: NodeJS.ProcessEnv, appDirs?: string[]): string | null {
  const home = env['HOME'];
  const pathVar = env['PATH'];
  // 单元测试传空 env（{}）时不扫描本机目录，保持测试确定性
  if (!appDirs && !home && !pathVar) return null;

  const roots = appDirs ?? ['/Applications', ...(home ? [join(home, 'Applications')] : [])];
  let best: { path: string; mtime: number } | null = null;
  for (const root of roots) {
    for (const rel of DARWIN_BUNDLE_REL_PATHS) {
      const p = join(root, rel);
      try {
        const st = statSync(p);
        if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { path: p, mtime: st.mtimeMs };
      } catch {
        // 未安装对应的应用包
      }
    }
  }
  if (best) return best.path;

  const binDirs = [
    ...(pathVar ? pathVar.split(':').filter(Boolean) : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(home ? [join(home, '.local', 'bin')] : []),
  ];
  for (const dir of new Set(binDirs)) {
    const p = join(dir, 'codex');
    if (isFile(p)) return p;
  }
  return null;
}

/** 找本机 codex：CODEX_BIN 优先；Windows 查 %LOCALAPPDATA%\OpenAI\Codex\bin\<版本>\codex.exe；macOS 查 ChatGPT/Codex 应用包及 PATH。 */
export function findCodexExe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  darwinAppDirs?: string[],
): string | null {
  const fromEnv = env['CODEX_BIN'];
  if (fromEnv) return isFile(fromEnv) ? fromEnv : null;

  const local = env['LOCALAPPDATA'];
  if (local) {
    const root = join(local, 'OpenAI', 'Codex', 'bin');
    let best: { path: string; mtime: number } | null = null;
    let dirs: string[] = [];
    try {
      dirs = readdirSync(root);
    } catch {
      return null;
    }
    for (const d of dirs) {
      if (d.includes('.staging')) continue;
      const p = join(root, d, 'codex.exe');
      try {
        const st = statSync(p);
        if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { path: p, mtime: st.mtimeMs };
      } catch {
        // 这个版本目录里没有 codex.exe
      }
    }
    return best?.path ?? null;
  }

  if (platform === 'darwin') return findDarwinCodex(env, darwinAppDirs);
  return null;
}

/** 读一次额度。没装 Codex、启动失败、超时、出错都返回 null（调用方保留上次的值）。 */
export function readCodexRateLimits(exe: string | null = findCodexExe(), args: string[] = ['app-server'], timeoutMs = TIMEOUT_MS): Promise<unknown | null> {
  if (!exe) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(exe, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: codexAppServerEnv(process.env, process.platform, exe),
    });
    const finish = (value: unknown | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // 已经退出了
      }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stderr.on('data', () => {});
    // 管道断了（对方先退出）时的写入错误：没人接会变成未处理的异常，把数据核心进程带崩
    child.stdin.on('error', () => finish(null));

    let nextId = 1;
    const pending = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();
    const send = (msg: object) => {
      try {
        child.stdin.write(JSON.stringify(msg) + '\n');
      } catch {
        finish(null);
      }
    };
    const request = (method: string, params: object) =>
      new Promise<{ result?: unknown; error?: unknown }>((done) => {
        const id = nextId++;
        pending.set(id, done);
        send({ id, method, params });
      });

    createInterface({ input: child.stdout }).on('line', (line) => {
      let msg: { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      // 一行 `null`、数字之类不是对象的：跳过（审查第 1 轮第 1 条：读属性会抛错，没人接就把数据核心带崩）
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      if (typeof msg.id === 'number' && msg.method === undefined) {
        const done = pending.get(msg.id);
        pending.delete(msg.id);
        done?.(msg);
        return;
      }
      // 对方要我们确认什么（审批之类）：一律拒绝
      if (msg.id !== undefined && typeof msg.method === 'string') {
        send({ id: msg.id, error: { code: -32601, message: 'TokenDock 只读额度，不处理这个请求' } });
      }
    });

    void (async () => {
      const init = await request('initialize', { clientInfo: { name: 'tokendock', title: 'TokenDock', version: '0.2.0' } });
      if (init.error) return finish(null);
      send({ method: 'initialized' });
      const r = await request('account/rateLimits/read', {});
      finish(r.error ? null : (r.result ?? null));
    })();
  });
}
