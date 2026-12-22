import { spawn, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAC_ARM64_ASSET } from '../../core/update/release';
import { ZipError } from '../../core/update/zip-extract';
import { readPackedAsarVersion } from '../update/asar-version';
import type { PlatformUpdateDriver } from '../update/driver';
import { rawFs } from '../update/raw-fs';
import { APPLY_SH } from './apply-script';

export interface DarwinUpdateOptions {
  fs?: Partial<Pick<typeof rawFs,
    'lstat' | 'mkdir' | 'open' | 'readFile' | 'readdir' | 'readlink' | 'realpath' | 'rename' | 'rm' | 'stat' | 'unlink' | 'writeFile'>>;
  spawn?: (file: string, args: string[], options: SpawnOptions) => Pick<ReturnType<typeof spawn>, 'once' | 'kill' | 'unref'>;
  statfs?: (path: string) => Promise<{ bsize: number; bavail: number }>;
  readAsarVersion?: (asarPath: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  tempDir?: string;
  arch?: string;
  acceptTimeoutMs?: number;
}

const BUNDLE_TOP_FILES = /^(?:\.DS_Store|Icon\r|\.tokendock-keep)$/;
const EXPECTED_BUNDLE_ID = 'com.electron.tokendock';
const EXPECTED_EXECUTABLE = 'TokenDock';
const MAX_BUNDLE_ENTRIES = 20_000;
const MAX_BUNDLE_DEPTH = 64;
const FILTERED_ENV = new Set([
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ASAR', 'NODE_OPTIONS', 'NODE_V8_COVERAGE',
]);
// 正式包不向替换脚本传递更新变量。测试包保留本机地址等，只去掉旧的就绪令牌和自动启动指令。
const FILTERED_UPDATE_ENV = __ENABLE_UPDATE_TEST_SERVER__
  ? /^TOKENDOCK_UPDATE_(?:VERIFY_TOKEN|TEST_AUTOSTART)$/i : /^TOKENDOCK_UPDATE_/i;
const MINUTE = 60_000;

function normalizeCompareDir(path: string): string {
  const slashPath = process.platform === 'win32' ? path.replace(/\\/g, '/') : path;
  const normalized = posix.normalize(slashPath);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

function containsDir(parent: string, child: string): boolean {
  const root = normalizeCompareDir(parent);
  const dir = normalizeCompareDir(child);
  if (root === '/') return dir.startsWith('/');
  return dir === root || dir.startsWith(root + '/');
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function readPlistString(plistXml: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(plistXml);
  return match ? match[1]!.trim() : null;
}

/** 校验 .app 内部树结构：无越界/绝对符号链接、无特殊设备文件、总条目数受限。 */
async function verifyBundleTree(
  bundleDir: string,
  files: Pick<typeof rawFs, 'lstat' | 'readdir' | 'readlink' | 'realpath'>,
): Promise<boolean> {
  const realBundle = normalizeCompareDir(await files.realpath(bundleDir));
  const logicalBundle = normalizeCompareDir(bundleDir);
  let count = 0;

  async function walk(dir: string, depth: number): Promise<boolean> {
    if (depth > MAX_BUNDLE_DEPTH) return false;
    const entries = await files.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (++count > MAX_BUNDLE_ENTRIES) return false;
      const fullPath = join(dir, entry.name);
      const info = await files.lstat(fullPath);
      if (info.isSymbolicLink()) {
        const target = await files.readlink(fullPath);
        if (!target || isAbsolute(target) || posix.isAbsolute(target)) return false;
        const resolvedLogical = resolve(dirname(fullPath), target);
        if (!containsDir(logicalBundle, resolvedLogical)) return false;
        // 符号链接目标必须实际存在且解析后仍落在 bundle 内。
        const resolvedReal = normalizeCompareDir(await files.realpath(fullPath));
        if (!containsDir(realBundle, resolvedReal)) return false;
      } else if (info.isDirectory()) {
        if (!(await walk(fullPath, depth + 1))) return false;
      } else if (!info.isFile()) {
        return false;
      }
    }
    return true;
  }

  return walk(bundleDir, 0);
}

/**
 * macOS 端更新驱动（Apple Silicon arm64）：
 * - 预检：拒绝开发版、App Translocation、非 .app / 系统目录、数据目录嵌套、无写权限、磁盘空间不足；
 * - 解压：使用系统 /usr/bin/ditto -xk 保留 Frameworks 符号链接，再遍历校验所有符号链接不越界，并核对 Info.plist 与 app.asar 版本；
 * - 替换：脱离父进程启动 /bin/sh 执行 apply.sh，完成接手确认、等待退出、同盘 rename、健康观察与自动回滚。
 */
export function createDarwinUpdateDriver(opts: DarwinUpdateOptions = {}): PlatformUpdateDriver {
  const files = { ...rawFs, ...opts.fs };
  const spawnHelper = opts.spawn ?? spawn;
  const statfs = opts.statfs ?? rawFs.statfs;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const tempDir = opts.tempDir ?? tmpdir();
  const arch = opts.arch ?? process.arch;
  const readAsarVersion = opts.readAsarVersion ?? ((asar: string) => readPackedAsarVersion(asar, files.open));

  function unsafePlace(appDir: string): string | undefined {
    const normalized = normalizeCompareDir(appDir);
    if (/(?:^|\/)AppTranslocation\//.test(normalized)) {
      return 'App Translocation 临时路径';
    }
    if (normalized === '/') return '系统根目录';
    if (containsDir('/System', normalized)) return 'System';
    const places = new Map<string | undefined, string>([
      ['/Applications', '应用程序'],
      ['/Library', '资源库'],
      ['/Users', '用户'],
      ['/tmp', '临时文件夹'],
      ['/private/tmp', '临时文件夹'],
      [home, '用户文件夹'],
      [posix.join(home, 'Desktop'), '桌面'],
      [posix.join(home, 'Downloads'), '下载'],
      [posix.join(home, 'Documents'), '文档'],
      [posix.join(home, 'Applications'), '应用程序'],
      [tempDir, '临时文件夹'],
    ]);
    for (const [dir, label] of places) {
      if (dir && normalized === normalizeCompareDir(dir)) return label;
    }
  }

  async function checkWritable(dir: string): Promise<void> {
    const probe = join(dir, `.tokendock-write-test-${randomBytes(6).toString('hex')}`);
    await files.writeFile(probe, '', { flag: 'wx' });
    await files.unlink(probe);
  }

  async function removeStale(dir: string, match: RegExp, kind: 'dir' | 'file', before: number, requiredMarker?: string): Promise<void> {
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
        if (requiredMarker && !(await files.lstat(join(path, requiredMarker))).isFile()) continue;
        await files.rm(path, { recursive: kind === 'dir', force: true });
      } catch (error) {
        if (!missing(error)) firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  async function runDittoExtract(zip: string, dest: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new ZipError('aborted', '已取消解压');
    await new Promise<void>((done, reject) => {
      const child = spawnHelper('/usr/bin/ditto', ['-x', '-k', '--noqtn', '--norsrc', zip, dest], {
        detached: false,
        stdio: 'ignore',
        cwd: dirname(dest),
      });
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else done();
      };
      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        finish(new ZipError('aborted', '已取消解压'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => finish(error));
      child.once('exit', (code, sig) => {
        if (signal?.aborted) finish(new ZipError('aborted', '已取消解压'));
        else if (code === 0) finish();
        else finish(new Error(`ditto 解压失败（${code ?? sig}）`));
      });
    });
  }

  return {
    supported: arch === 'arm64',
    assetName: MAC_ARM64_ASSET,
    async preflight({ appDir, dataDir, needBytes, isPackaged }) {
      if (!isPackaged) return { code: 'dev-mode' };
      if (!isAbsolute(appDir) && !posix.isAbsolute(appDir)) return { code: 'unsafe-dir', unsafeKind: 'mixed' };
      let placeName = unsafePlace(appDir);
      if (placeName) return { code: 'unsafe-dir', unsafeKind: 'system', placeName };
      if (!basename(normalizeCompareDir(appDir)).endsWith('.app')) {
        return { code: 'unsafe-dir', unsafeKind: 'mixed' };
      }

      const parent = dirname(appDir.replace(/[\\/]+$/, '') || appDir);
      try {
        const linfo = await files.lstat(appDir);
        if (!linfo.isDirectory()) return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        const realAppDir = await files.realpath(appDir);
        placeName = unsafePlace(realAppDir);
        if (placeName) return { code: 'unsafe-dir', unsafeKind: 'system', placeName };

        const realDataDir = await files.realpath(dataDir).catch((error: unknown) => {
          if (missing(error)) return resolve(dataDir);
          throw error;
        });
        if (containsDir(realAppDir, realDataDir) || containsDir(appDir, dataDir)) {
          return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        }

        // .app 顶层只能有 Contents 目录和少量 Finder/恢复标记文件，防止用户混放其他文件被整包替换删掉。
        const topEntries = await files.readdir(appDir, { withFileTypes: true });
        let hasContents = false;
        for (const entry of topEntries) {
          if (entry.isDirectory() && entry.name === 'Contents') {
            hasContents = true;
            continue;
          }
          if (!(entry.isFile() && BUNDLE_TOP_FILES.test(entry.name))) {
            return { code: 'unsafe-dir', unsafeKind: 'mixed' };
          }
        }
        if (!hasContents) return { code: 'unsafe-dir', unsafeKind: 'mixed' };

        // 核对确实是 TokenDock 应用包，避免误替换其他 .app。
        const plistText = await files.readFile(join(appDir, 'Contents', 'Info.plist'), 'utf8').catch(() => null);
        if (!plistText || readPlistString(plistText, 'CFBundleIdentifier') !== EXPECTED_BUNDLE_ID) {
          return { code: 'unsafe-dir', unsafeKind: 'mixed' };
        }
        const exeStat = await files.stat(join(appDir, 'Contents', 'MacOS', EXPECTED_EXECUTABLE)).catch(() => null);
        if (!exeStat?.isFile()) return { code: 'unsafe-dir', unsafeKind: 'mixed' };

        await checkWritable(appDir);
        await checkWritable(parent);
        const { bavail, bsize } = await statfs(parent);
        const freeBytes = bavail * bsize;
        if (freeBytes < needBytes) return { code: 'disk-full', needBytes, freeBytes };
        return null;
      } catch {
        return { code: 'not-writable' };
      }
    },
    async extractAndVerify(zip, stagingDir, targetVersion, signal, onProgress) {
      const unzipDir = join(dirname(stagingDir), 'unzip');
      try {
        await files.mkdir(stagingDir, { recursive: true });
        if ((await files.readdir(stagingDir)).length > 0) return 'extract-failed';
        await files.mkdir(unzipDir, { recursive: true });
        onProgress?.(5, 100);
        await runDittoExtract(zip, unzipDir, signal);
        onProgress?.(70, 100);
      } catch (error) {
        if (error instanceof ZipError && error.code === 'aborted') throw error;
        return 'extract-failed';
      }

      const extractedApp = join(unzipDir, 'TokenDock.app');
      try {
        if (signal?.aborted) throw new ZipError('aborted', '已取消解压');
        const appInfo = await files.lstat(extractedApp);
        if (!appInfo.isDirectory()) return 'bad-package';

        if (!(await verifyBundleTree(extractedApp, files))) return 'bad-package';
        onProgress?.(85, 100);

        const exePath = join(extractedApp, 'Contents', 'MacOS', EXPECTED_EXECUTABLE);
        const asarPath = join(extractedApp, 'Contents', 'Resources', 'app.asar');
        const plistPath = join(extractedApp, 'Contents', 'Info.plist');
        const frameworkCurrent = join(extractedApp, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'Current');

        const [exeInfo, asarInfo, plistInfo, fwInfo] = await Promise.all([
          files.stat(exePath),
          files.stat(asarPath),
          files.stat(plistPath),
          files.lstat(frameworkCurrent),
        ]);
        if (!exeInfo.isFile() || exeInfo.size === 0 || (process.platform !== 'win32' && (exeInfo.mode & 0o111) === 0)) return 'bad-package';
        if (!asarInfo.isFile() || asarInfo.size === 0) return 'bad-package';
        if (!plistInfo.isFile() || plistInfo.size === 0) return 'bad-package';
        if (!fwInfo.isSymbolicLink() && !fwInfo.isDirectory()) return 'bad-package';

        const plistText = await files.readFile(plistPath, 'utf8');
        if (readPlistString(plistText, 'CFBundleIdentifier') !== EXPECTED_BUNDLE_ID ||
            readPlistString(plistText, 'CFBundleExecutable') !== EXPECTED_EXECUTABLE ||
            readPlistString(plistText, 'CFBundleShortVersionString') !== targetVersion) {
          return 'bad-package';
        }
        if (await readAsarVersion(asarPath) !== targetVersion) return 'bad-package';

        // 将校验通过的 TokenDock.app 提升为 stagingDir 本身，使 apply.sh 可直接同盘 rename 替换 appDir。
        await files.rm(stagingDir, { recursive: true, force: true });
        await files.rename(extractedApp, stagingDir);
        await files.rm(unzipDir, { recursive: true, force: true }).catch(() => {});
        onProgress?.(100, 100);
        return null;
      } catch (error) {
        if (error instanceof ZipError && error.code === 'aborted') throw error;
        return 'bad-package';
      }
    },
    async launchApplyHelper(cfg) {
      const helperDir = join(tempDir, `tokendock-updater-${randomBytes(6).toString('hex')}`);
      await files.mkdir(helperDir, { mode: 0o700 });
      const script = join(helperDir, 'apply.sh');
      const config = join(helperDir, 'config.json');
      let child: Pick<ReturnType<typeof spawn>, 'once' | 'kill' | 'unref'> | null = null;
      try {
        await files.writeFile(script, APPLY_SH, { encoding: 'utf8', mode: 0o700 });
        await files.writeFile(config, JSON.stringify(cfg), { encoding: 'utf8', mode: 0o600 });

        const helperEnv: NodeJS.ProcessEnv = Object.fromEntries(
          Object.entries(env).filter(([name]) => !FILTERED_ENV.has(name.toUpperCase()) && !FILTERED_UPDATE_ENV.test(name)),
        );
        // Node 会自动把覆盖率目录加回显式传入的 env，除非 env 自己有这个属性。
        Object.defineProperty(helperEnv, 'NODE_V8_COVERAGE', { value: undefined });

        child = spawnHelper('/bin/sh', [script, config], {
          detached: true,
          stdio: 'ignore',
          cwd: tempDir,
          env: helperEnv,
        });
        child.unref?.();

        let spawnFailure: Error | null = null;
        child.once('error', (error) => { spawnFailure = error; });
        child.once('exit', (code, sig) => {
          if (code !== 0) spawnFailure ??= new Error(`替换脚本异常退出（${code ?? sig}）`);
        });

        const deadline = performance.now() + (opts.acceptTimeoutMs ?? 15_000);
        while (performance.now() < deadline) {
          const accepted = await files.readFile(cfg.acceptedFile, 'utf8').catch(() => undefined);
          if (accepted === cfg.readyToken) return;
          if (spawnFailure) throw spawnFailure;
          const remaining = deadline - performance.now();
          if (remaining <= 0) break;
          await delay(Math.min(100, remaining));
        }
        if (spawnFailure) throw spawnFailure;
        throw new Error('替换脚本确认接手超时');
      } catch (error) {
        // 先撤回配置，晚启动的替换脚本读不到参数就会退出。
        await files.unlink(config).catch(() => {});
        try { child?.kill('SIGTERM'); } catch { /* ignore */ }
        await files.rm(helperDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },
    async cleanupStale(appDir, dataDir) {
      const parent = dirname(appDir.replace(/[\\/]+$/, '') || appDir);
      const now = Date.now();
      const results = await Promise.allSettled([
        removeStale(parent, /^\.tokendock-update-work-.+$/, 'dir', now - 10 * MINUTE),
        removeStale(parent, /^\.tokendock-update-backup-.+$/, 'dir', now - 10 * MINUTE, '.tokendock-done'),
        removeStale(tempDir, /^tokendock-updater-.+$/, 'dir', now - 60 * MINUTE),
        removeStale(dataDir, /^update-ready-.+\.ok$/, 'file', now - 60 * MINUTE),
      ]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}
