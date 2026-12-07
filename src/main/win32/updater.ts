import { spawn, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WINDOWS_ASSET } from '../../core/update/release';
import { extractZip, ZipError } from '../../core/update/zip-extract';
import type { PlatformUpdateDriver } from '../update/driver';
import { rawFs } from '../update/raw-fs';
import { APPLY_PS1 } from './apply-script';

interface Win32UpdateOptions {
  fs?: Partial<Pick<typeof rawFs,
    'lstat' | 'mkdir' | 'open' | 'readFile' | 'readdir' | 'realpath' | 'rm' | 'stat' | 'unlink' | 'writeFile'>>;
  spawn?: (file: string, args: string[], options: SpawnOptions) => Pick<ReturnType<typeof spawn>, 'once' | 'kill'>;
  statfs?: (path: string) => Promise<{ bsize: number; bavail: number }>;
  readAsarVersion?: (asarPath: string) => Promise<string>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  tempDir?: string;
  acceptTimeoutMs?: number;
}

const APP_FILES = /^(?:.*\.(?:dll|pak|bin|dat)|LICENSE.*|TokenDock.*|version|vk_swiftshader_icd\.json|debug\.log|desktop\.ini|Thumbs\.db|\.tokendock-keep)$/i;
const APP_DIRS = /^(?:locales|resources)$/i;
const MAX_ASAR_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const FILTERED_ENV = new Set([
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
  'TOKENDOCK_UPDATE_VERIFY_TOKEN', 'TOKENDOCK_UPDATE_TEST_AUTOSTART',
]);
const APPLY_LAUNCHER_COMMAND = Buffer.from(`
$ErrorActionPreference = 'Stop'
$ps = $env:TOKENDOCK_APPLY_POWERSHELL
$script = $env:TOKENDOCK_APPLY_SCRIPT
$config = $env:TOKENDOCK_APPLY_CONFIG
Remove-Item Env:TOKENDOCK_APPLY_POWERSHELL, Env:TOKENDOCK_APPLY_SCRIPT, Env:TOKENDOCK_APPLY_CONFIG
$argsLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $script + '" -ConfigPath "' + $config + '"'
Start-Process -FilePath $ps -ArgumentList $argsLine -WindowStyle Hidden -WorkingDirectory (Split-Path -Parent $script)
`, 'utf16le').toString('base64');
const MINUTE = 60_000;

function normalizeDir(path: string): string {
  return win32.normalize(path).replace(/\\+$/, '').toLowerCase();
}

function containsDir(parent: string, child: string): boolean {
  const root = normalizeDir(parent);
  const dir = normalizeDir(child);
  return dir === root || dir.startsWith(root + '\\');
}

function driveLetter(path: string): string | undefined {
  return /^([a-z]):/i.exec(win32.parse(path).root)?.[1]?.toUpperCase();
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function readPackedAsarVersion(asar: string, openFile: typeof rawFs.open): Promise<string | null> {
  // Electron 的 fs 会缓存 asar 句柄，导致 Windows 上删不掉暂存目录；用 rawFs 直接读取并关闭。
  const handle = await openFile(asar, 'r');
  try {
    const prefixSize = 16;
    const { size: fileSize } = await handle.stat();
    if (!Number.isSafeInteger(fileSize) || fileSize < prefixSize) return null;

    const readBytes = async (size: number, position: number): Promise<Buffer> => {
      const bytes = Buffer.alloc(size);
      const { bytesRead } = await handle.read(bytes, 0, size, position);
      if (bytesRead !== size) throw new Error('asar 文件读取不完整');
      return bytes;
    };

    const prefix = await readBytes(prefixSize, 0);
    const headerPickleSize = prefix.readUInt32LE(4);
    const payloadSize = prefix.readUInt32LE(8);
    const jsonSize = prefix.readUInt32LE(12);
    const dataStart = 8 + headerPickleSize;
    // 两个 Pickle 分别存放头部长度，以及四字节对齐的 JSON 头。
    if (prefix.readUInt32LE(0) !== 4 || headerPickleSize % 4 !== 0 || payloadSize !== headerPickleSize - 4 ||
        dataStart > fileSize || jsonSize === 0 || jsonSize > MAX_ASAR_JSON_BYTES || jsonSize + 4 > payloadSize) return null;

    const header = JSON.parse((await readBytes(jsonSize, prefixSize)).toString('utf8')) as {
      files?: Record<string, { size?: unknown; offset?: unknown; unpacked?: unknown }>;
    } | null;
    const entry = header?.files?.['package.json'];
    if (!entry || entry.unpacked === true) return null;
    const { size, offset: offsetText } = entry;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PACKAGE_JSON_BYTES ||
        typeof offsetText !== 'string' || !/^\d+$/.test(offsetText)) return null;
    const offset = Number(offsetText);
    if (!Number.isSafeInteger(offset) || offset > fileSize - dataStart - size) return null;

    const metadata = JSON.parse((await readBytes(size, dataStart + offset)).toString('utf8')) as { version?: unknown } | null;
    return typeof metadata?.version === 'string' ? metadata.version : null;
  } finally {
    await handle.close();
  }
}

export function createWin32UpdateDriver(opts: Win32UpdateOptions = {}): PlatformUpdateDriver {
  const files = { ...rawFs, ...opts.fs };
  const spawnHelper = opts.spawn ?? spawn;
  const statfs = opts.statfs ?? rawFs.statfs;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const tempDir = opts.tempDir ?? tmpdir();
  const readAsarVersion = opts.readAsarVersion ?? ((asar: string) => readPackedAsarVersion(asar, files.open));
  const envValue = (name: string): string | undefined => {
    const key = Object.keys(env).find((key) => key.toUpperCase() === name);
    return key === undefined ? undefined : env[key];
  };

  function unsafePlace(appDir: string): string | undefined {
    const normalized = normalizeDir(appDir);
    const root = win32.parse(appDir).root;
    if (root && win32.isAbsolute(appDir) && normalized === normalizeDir(root)) {
      const drive = driveLetter(appDir);
      return drive ? `${drive} 盘根目录` : '共享盘根目录';
    }
    const oneDrive = envValue('ONEDRIVE');
    const places = new Map<string | undefined, string>([
      [home, '用户文件夹'],
      [win32.join(home, 'Desktop'), '桌面'],
      [win32.join(home, 'Downloads'), '下载'],
      [win32.join(home, 'Documents'), '文档'],
      [oneDrive && win32.join(oneDrive, 'Desktop'), '桌面'],
      [oneDrive && win32.join(oneDrive, 'Documents'), '文档'],
      [envValue('PROGRAMFILES'), 'Program Files'],
      [envValue('PROGRAMFILES(X86)'), 'Program Files'],
      [envValue('SYSTEMROOT'), 'Windows'],
      [envValue('TEMP'), '临时文件夹'],
      [tempDir, '临时文件夹'],
    ]);
    for (const [dir, label] of places) {
      if (dir && normalized === normalizeDir(dir)) return label;
    }
  }

  async function checkWritable(dir: string): Promise<void> {
    const probe = join(dir, `.tokendock-write-test-${randomBytes(6).toString('hex')}`);
    await files.writeFile(probe, '', { flag: 'wx' });
    await files.unlink(probe);
  }

  async function removeStale(dir: string, match: RegExp, kind: 'dir' | 'file', before: number, keepMarker?: string): Promise<void> {
    const entries = await files.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    let firstError: unknown;
    for (const entry of entries) {
      if (!match.test(entry.name) || (kind === 'dir' ? !entry.isDirectory() : !entry.isFile())) continue;
      const path = join(dir, entry.name);
      try {
        if ((await files.lstat(path)).mtimeMs >= before) continue;
        if (keepMarker) {
          const marker = await files.lstat(join(path, keepMarker)).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
          if (marker) continue;
        }
        await files.rm(path, { recursive: kind === 'dir', force: true });
      } catch (error) {
        if (!missing(error)) firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  return {
    supported: true,
    assetName: WINDOWS_ASSET,
    async preflight({ appDir, dataDir, needBytes, isPackaged }) {
      if (!isPackaged) return { code: 'dev-mode' };
      let placeName = unsafePlace(appDir);
      if (placeName) return { code: 'unsafe-dir', unsafeKind: 'system', placeName };
      const parent = dirname(appDir);
      try {
        const realAppDir = await files.realpath(appDir);
        placeName = unsafePlace(realAppDir);
        if (placeName) return { code: 'unsafe-dir', unsafeKind: 'system', placeName };
        if (!(await files.lstat(appDir)).isDirectory()) return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        const realDataDir = await files.realpath(dataDir).catch((error: unknown) => {
          if (missing(error)) return resolve(dataDir);
          throw error;
        });
        // 配置路径在程序目录内的联接也会随程序目录被替换。
        if (containsDir(realAppDir, realDataDir) || containsDir(appDir, dataDir)) {
          return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        }
        const entries = await files.readdir(appDir, { withFileTypes: true });
        if (entries.some((entry) => !(entry.isFile() && APP_FILES.test(entry.name)) &&
                                    !(entry.isDirectory() && APP_DIRS.test(entry.name)))) {
          return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        }
        await checkWritable(appDir);
        await checkWritable(parent);
        const { bavail, bsize } = await statfs(parent);
        const freeBytes = bavail * bsize;
        if (freeBytes < needBytes) return { code: 'disk-full', drive: driveLetter(appDir), needBytes, freeBytes };
        return null;
      } catch {
        return { code: 'not-writable' };
      }
    },
    async extractAndVerify(zip, stagingDir, targetVersion, signal, onProgress) {
      try {
        await files.mkdir(stagingDir, { recursive: true });
        if ((await files.readdir(stagingDir)).length > 0) return 'extract-failed';
        await extractZip(zip, stagingDir, { signal, onProgress, fs: files });
      } catch (error) {
        if (error instanceof ZipError && error.code === 'aborted') throw error;
        return 'extract-failed';
      }
      const resources = join(stagingDir, 'resources');
      const asar = join(resources, 'app.asar');
      const koffi = join(resources, 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');
      try {
        for (const file of [join(stagingDir, 'TokenDock.exe'), asar, koffi]) {
          const info = await files.stat(file);
          if (!info.isFile() || info.size === 0) return 'bad-package';
        }
        return await readAsarVersion(asar) === targetVersion ? null : 'bad-package';
      } catch {
        return 'bad-package';
      }
    },
    async launchApplyHelper(cfg) {
      const systemRoot = envValue('SYSTEMROOT');
      if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error('缺少 Windows 系统目录');
      const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const helperDir = join(tempDir, `tokendock-updater-${randomBytes(6).toString('hex')}`);
      await files.mkdir(helperDir);
      const config = join(helperDir, 'config.json');
      try {
        const script = join(helperDir, 'apply.ps1');
        await files.writeFile(script, `\uFEFF${APPLY_PS1}`, 'utf8');
        await files.writeFile(config, JSON.stringify(cfg), 'utf8');
        const helperEnv = {
          ...Object.fromEntries(Object.entries(env).filter(([name]) => !FILTERED_ENV.has(name.toUpperCase()))),
          TOKENDOCK_APPLY_POWERSHELL: powershell,
          TOKENDOCK_APPLY_SCRIPT: script,
          TOKENDOCK_APPLY_CONFIG: config,
        };
        // Node 会自动把覆盖率目录加回显式传入的 env，除非 env 自己有这个属性。
        Object.defineProperty(helperEnv, 'NODE_V8_COVERAGE', { value: undefined });
        // detached: true 会让 Windows PowerShell 5.1 因为缺少控制台而直接退出。
        // 非 detached 的子进程随 libuv 的作业对象结束。该作业允许孙进程脱离，
        // 因此跳板在独立隐藏控制台启动替换脚本，让它在 TokenDock 退出后继续运行。
        const child = spawnHelper(powershell, [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', APPLY_LAUNCHER_COMMAND,
        ], { detached: false, stdio: 'ignore', windowsHide: true, cwd: tempDir, env: helperEnv });
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            reject(new Error('PowerShell 跳板启动超时'));
            child.kill();
          }, 15_000);
          child.once('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
          child.once('exit', (code, signal) => {
            clearTimeout(timeout);
            if (code === 0) resolve();
            else reject(new Error(`PowerShell 跳板异常退出（${code ?? signal}）`));
          });
        });

        const deadline = performance.now() + (opts.acceptTimeoutMs ?? 15_000);
        while (performance.now() < deadline) {
          // 读不到（还没写、正被写入或杀毒扫描短暂占用）都当作还没确认，到点为止
          const accepted = await files.readFile(cfg.acceptedFile, 'utf8').catch(() => undefined);
          if (accepted === cfg.readyToken) return;
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          await delay(Math.min(100, remaining));
        }
        throw new Error('替换脚本确认接手超时');
      } catch (error) {
        // 先撤回配置，晚启动的替换脚本读不到参数就会退出。
        await files.unlink(config).catch(() => {});
        await files.rm(helperDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },
    async cleanupStale(appDir, dataDir) {
      const parent = dirname(appDir);
      const now = Date.now();
      const results = await Promise.allSettled([
        removeStale(parent, /^\.tokendock-update-work-.+$/i, 'dir', now - 10 * MINUTE),
        (async () => {
          const exe = await files.stat(join(appDir, 'TokenDock.exe')).catch((error: unknown) => {
            if (!missing(error)) throw error;
          });
          if (exe?.isFile()) {
            await removeStale(parent, /^\.tokendock-update-backup-.+$/i, 'dir', now - 10 * MINUTE, '.tokendock-keep');
          }
        })(),
        removeStale(tempDir, /^tokendock-updater-.+$/i, 'dir', now - 60 * MINUTE),
        removeStale(dataDir, /^update-ready-.+\.ok$/i, 'file', now - 60 * MINUTE),
      ]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}
