// Windows 真机核对。先退出正在使用的 TokenDock（测试包使用同一个单实例锁）。
// 在程序目录用 PowerShell 打测试包：
//   $env:TOKENDOCK_UPDATE_TEST_BUILD='1'; npm run package
//   node scripts/verify-self-update.mjs [场景名|all]
// VERIFY_OUT 默认 ../evidence/13-self-update/e2e。结果只存本机，不提交。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createPackageWithOptions, extractAll, extractFile, listPackage, uncache } from '@electron/asar';
import { makeRunDir, scrubHome } from './lib/script-privacy.mjs';

const program = resolve(import.meta.dirname, '..');
const packaged = join(program, 'release', 'TokenDock-win32-x64');
const verifyOut = resolve(process.env['VERIFY_OUT'] || join(program, '..', 'evidence', '13-self-update', 'e2e'));
const assetName = 'TokenDock-win-x64.zip';
const checksumName = `${assetName}.sha256`;
const targetVersion = '9.9.9';
const latestPath = '/repos/weit0529/token-dock/releases/latest';
const downloadPath = '/weit0529/token-dock/releases/download/';
const tempPrefix = '更新 测试-';
const scenarios = ['upgrade', 'latest', 'not-found', 'prerelease', 'checksum', 'stalled', 'no-asset', 'readonly', 'mixed', 'rollback'];
const noAssets = new Set(['latest', 'not-found', 'prerelease', 'no-asset', 'readonly', 'mixed']);
const errors = {
  checksum: 'checksum-mismatch',
  stalled: 'stalled',
  'no-asset': 'no-asset',
  readonly: 'not-writable',
  mixed: 'unsafe-dir',
  rollback: 'launch-failed',
};
const systemRoot = process.env['SystemRoot'];
const systemEnvNames = new Set(['SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP']);
const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemEnvNames.has(key.toUpperCase())));
const settings = JSON.stringify({
  autoCheckUpdates: false,
  orientation: 'top', glassTransparency: 75,
  shown: { claude: true, codex: false, gemini: false, deepseek: false },
}, null, 2);
const syntheticUsage = {
  tool: 'claude', key: 'SYNTH-self-update-event', sessionId: 'SYNTH-self-update-session',
  ts: Date.UTC(2026, 0, 2, 3, 4, 5), model: 'SYNTH-self-update-model',
  uncachedInput: 123, cacheWrite5m: 11, cacheWrite1h: 7, cacheRead: 35, output: 97, reasoning: 13,
};
const usageColumns = Object.keys(syntheticUsage);
const exec = promisify(execFile);

function ps(script, env = {}, timeout = 20_000) {
  const exe = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from("$ErrorActionPreference = 'Stop'\n" + script, 'utf16le').toString('base64');
  return exec(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    env: { ...systemEnv, ...env }, windowsHide: true, timeout,
  });
}

function icacls(args) {
  return exec(join(systemRoot, 'System32', 'icacls.exe'), args, {
    env: systemEnv, windowsHide: true, timeout: 20_000,
  });
}

function asarPath(appDir) {
  return join(appDir, 'resources', 'app.asar');
}

function readVersion(appDir) {
  const archive = asarPath(appDir);
  uncache(archive);
  return JSON.parse(extractFile(archive, 'package.json').toString('utf8')).version;
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function appManifest(appDir) {
  const manifest = [];
  async function walk(dir, prefix) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = join(dir, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        manifest.push(['dir', name]);
        await walk(file, name + '/');
      } else {
        assert(entry.isFile(), '程序文件夹出现了非常规文件');
        manifest.push(['file', name, await sha256(file)]);
      }
    }
  }
  await walk(appDir, '');
  return manifest;
}

function hashApp(manifest) {
  const hash = createHash('sha256');
  for (const entry of manifest) hash.update(JSON.stringify(entry));
  return hash.digest('hex');
}

async function buildArchive(root, broken) {
  const bundle = join(root, broken ? 'rollback' : 'upgrade');
  const stage = join(bundle, 'stage');
  const unpacked = join(bundle, 'asar');
  await mkdir(bundle);
  await cp(packaged, stage, { recursive: true });
  const archive = asarPath(stage);
  extractAll(archive, unpacked);
  const packageJson = join(unpacked, 'package.json');
  const metadata = JSON.parse(await readFile(packageJson, 'utf8'));
  await writeFile(packageJson, JSON.stringify({ ...metadata, version: targetVersion }), 'utf8');
  if (broken) {
    const entry = join(unpacked, 'out', 'main', 'index.js');
    await writeFile(entry, 'process.exit(3);\n' + await readFile(entry, 'utf8'), 'utf8');
  }
  await createPackageWithOptions(unpacked, archive, { unpack: '**/*.node' });
  if (!broken) await writeFile(join(stage, 'resources', 'verify-new-build.txt'), `TokenDock ${targetVersion}\n`, 'utf8');

  const zip = join(bundle, assetName);
  await ps(String.raw`
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory(
    $env:TOKENDOCK_VERIFY_ZIP_SOURCE, $env:TOKENDOCK_VERIFY_ZIP_DESTINATION,
    [IO.Compression.CompressionLevel]::Optimal, $false)
`, { TOKENDOCK_VERIFY_ZIP_SOURCE: stage, TOKENDOCK_VERIFY_ZIP_DESTINATION: zip }, 180_000);
  const sum = await sha256(zip);
  const checksum = `${sum}  ${assetName}\n`;
  await writeFile(join(bundle, checksumName), checksum, 'utf8');
  return { zip, size: (await stat(zip)).size, checksum, stage };
}

async function listen(server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  });
}

async function serve(test, oldVersion, artifact, requests) {
  const checksum = artifact.checksum;
  const zipTag = `v${test === 'latest' ? oldVersion : targetVersion}`;
  const prefix = downloadPath + zipTag + '/';
  const assets = [
    { name: checksumName, size: Buffer.byteLength(checksum) },
    { name: assetName, size: artifact.size },
  ].filter(({ name }) => test !== 'no-asset' || name === checksumName)
    .map((asset) => ({ ...asset, browser_download_url: 'https://github.com' + prefix + asset.name }));

  const attachments = createServer((req, res) => {
    requests.B.total++;
    if (req.url === '/' + checksumName) {
      requests.B.checksum++;
      const body = test === 'checksum' ? (checksum[0] === '0' ? '1' : '0') + checksum.slice(1) : checksum;
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) }).end(body);
    } else if (req.url === '/' + assetName) {
      requests.B.zip++;
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': artifact.size });
      const stalled = test === 'stalled';
      const file = createReadStream(artifact.zip, stalled ? { end: Math.floor(artifact.size / 2) - 1 } : {});
      file.once('error', () => res.destroy());
      res.once('close', () => file.destroy());
      file.pipe(res, { end: !stalled });
    } else {
      res.writeHead(404).end();
    }
  });
  let assetUrl;
  const github = createServer((req, res) => {
    requests.A.total++;
    if (req.url === latestPath) {
      requests.A.latest++;
      if (test === 'not-found') res.writeHead(404).end();
      else {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          tag_name: zipTag, draft: false, prerelease: test === 'prerelease', assets,
        }));
      }
    } else if (req.url === prefix + assetName || req.url === prefix + checksumName) {
      requests.A.redirects++;
      res.writeHead(302, { Location: assetUrl + '/' + req.url.slice(prefix.length) }).end();
    } else {
      res.writeHead(404).end();
    }
  });
  const stop = () => Promise.all([close(github), close(attachments)]);
  try {
    assetUrl = await listen(attachments);
    const apiUrl = await listen(github);
    return { apiUrl, assetUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function readLog(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function waitForLog(file, predicate, timeout) {
  const deadline = performance.now() + timeout;
  do {
    const log = await readLog(file);
    if (predicate(log)) return log;
    await delay(250);
  } while (performance.now() < deadline);
  throw new Error('等待更新结果超时，请查看场景日志');
}

function seedUsage(dataDir) {
  using db = new DatabaseSync(join(dataDir, 'tokendock.db'), { timeout: 1_000 });
  db.prepare(`INSERT INTO usage_events (${usageColumns.join(', ')})
    VALUES (${usageColumns.map((column) => `:${column}`).join(', ')})`).run(syntheticUsage);
}

function assertUsageRetained(dataDir) {
  using db = new DatabaseSync(join(dataDir, 'tokendock.db'), { readOnly: true, timeout: 1_000 });
  const row = db.prepare(`SELECT ${usageColumns.join(', ')} FROM usage_events WHERE tool = ? AND key = ?`)
    .get(syntheticUsage.tool, syntheticUsage.key);
  assert.deepEqual({ ...row }, syntheticUsage, '升级后合成用量记录应原样保留');
}

async function startOld(exe, dataDir, tempDir, urls, { autostart = true } = {}) {
  const home = join(dataDir, 'home');
  const localAppData = join(home, 'AppData', 'Local');
  const roamingAppData = join(home, 'AppData', 'Roaming');
  await mkdir(localAppData, { recursive: true });
  await mkdir(roamingAppData, { recursive: true });
  // Windows 环境的键不区分大小写，先剔除继承的临时目录。
  const inherited = Object.fromEntries(Object.entries(systemEnv).filter(([key]) => !['TEMP', 'TMP'].includes(key.toUpperCase())));
  const env = {
    ...inherited,
    LOCALAPPDATA: localAppData,
    APPDATA: roamingAppData,
    TEMP: tempDir,
    TMP: tempDir,
    TOKENDOCK_DATA_DIR: dataDir,
    TOKENDOCK_UPDATE_TEST_URL: urls.apiUrl,
    TOKENDOCK_UPDATE_TEST_ASSET_URL: urls.assetUrl,
    TOKENDOCK_UPDATE_TEST_AUTOSTART: autostart ? '1' : '0',
  };
  Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  const child = spawn(exe, [], { cwd: dirname(exe), env, windowsHide: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return child;
}

function stopApps(appDir) {
  return ps(String.raw`
$prefix = [IO.Path]::GetFullPath($env:TOKENDOCK_VERIFY_APP_DIR).TrimEnd([char]'\') + '\'
foreach ($item in Get-Process) {
    try { $path = $item.Path } catch { continue }
    if ($path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        Stop-Process -InputObject $item -Force -ErrorAction SilentlyContinue
    }
}
`, { TOKENDOCK_VERIFY_APP_DIR: appDir });
}

async function removeRunDir(root) {
  const path = resolve(root);
  assert(dirname(path) === resolve(tmpdir()) && basename(path).startsWith(tempPrefix), '清理目录必须位于本次核对的临时路径');
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function runScenario(test, oldVersion, getArchive) {
  const root = makeRunDir(tempPrefix);
  const appDir = join(root, 'TokenDock');
  const dataDir = join(root, 'data');
  const tempDir = join(root, 'temp');
  const exe = join(appDir, 'TokenDock.exe');
  const logFile = join(dataDir, 'app.log');
  const requests = { A: { total: 0, latest: 0, redirects: 0 }, B: { total: 0, checksum: 0, zip: 0 } };
  const problems = [];
  const start = performance.now();
  let urls;
  let aclSid;
  let appStarted = false;
  let appLog = '';
  let hashes;
  let installedVersion;
  const record = (error) => problems.push(scrubHome(error?.message ?? error));
  try {
    const artifact = await getArchive();
    await cp(packaged, appDir, { recursive: true });
    await mkdir(dataDir);
    await mkdir(tempDir);
    await writeFile(join(dataDir, 'settings.json'), settings, 'utf8');
    // 新鲜的合成价格缓存避免这次核对触发价格表联网。
    const price = { input: 0, output: 0, cacheRead: null, cacheWrite: null, cacheWrite1h: null, maxInputTokens: null, longContext: null };
    await writeFile(join(dataDir, 'pricing-cache.json'), JSON.stringify({
      schemaVersion: 1, fetchedAt: Date.now(), models: { synthetic: price },
    }));
    if (test === 'mixed') await writeFile(join(appDir, 'notes.txt'), 'synthetic notes', 'utf8');
    const before = hashApp(await appManifest(appDir));
    urls = await serve(test, oldVersion, artifact, requests);
    if (test === 'readonly') {
      const { stdout } = await ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value');
      aclSid = '*' + stdout.trim();
      assert.match(aclSid, /^\*S-\d+(?:-\d+)+$/);
      // 只拒绝在 root 创建文件和子目录，保留列目录权限。拒绝项不向子目录继承。
      await icacls([root, '/deny', aclSid + ':(WD,AD)']);
    }
    if (test === 'upgrade') {
      // 由旧版建好库，再预置一条只存在于库里的合成记录。
      const initializer = await startOld(exe, dataDir, tempDir, urls, { autostart: false });
      appStarted = true;
      await waitForLog(logFile, (log) => log.includes('数据核心：近两天日志导入完成'), 30_000);
      const exited = initializer.exitCode === null && initializer.signalCode === null
        ? once(initializer, 'exit', { signal: AbortSignal.timeout(20_000) })
        : undefined;
      await Promise.all([stopApps(appDir), exited]);
      seedUsage(dataDir);
    }
    await startOld(exe, dataDir, tempDir, urls);
    appStarted = true;
    const error = errors[test];
    const expectedLog = test === 'upgrade'
      ? `检查更新 idle current=${targetVersion} from=${oldVersion} to=${targetVersion}`
      : error ? ` error=${error}` : '检查更新 up-to-date ';
    const timeout = test === 'upgrade' || test === 'rollback' ? 180_000 : test === 'stalled' ? 110_000 : 30_000;
    appLog = await waitForLog(logFile, (log) => log.includes(expectedLog), timeout);

    assert.equal(requests.A.latest, 1, '应只查一次最新正式版');
    assert.equal(requests.B.total, noAssets.has(test) ? 0 : 2, '附件请求数不符合预期');
    assert.equal(requests.A.redirects, requests.B.total, '每个附件都应经 A 跳转到 B');
    assert.equal(await readFile(join(dataDir, 'settings.json'), 'utf8'), settings, '合成设置文件被改动');
    assert((await stat(exe)).isFile(), 'TokenDock.exe 的原路径丢失');
    installedVersion = readVersion(appDir);

    if (test === 'upgrade' || test === 'rollback') {
      const version = test === 'upgrade' ? targetVersion : oldVersion;
      assert.equal(installedVersion, version, '替换后的本机版本不符');
      const starts = appLog.split(/\r?\n/).filter((line) => line.endsWith(`启动 TokenDock ${version}`));
      assert.equal(starts.length, test === 'upgrade' ? 1 : 2, '重启次数不符');
      await assert.rejects(stat(join(dataDir, 'update-result.json')), { code: 'ENOENT' }, '启动后未消费结果文件');
    }
    const installed = await appManifest(appDir);
    hashes = { before, after: hashApp(installed) };
    if (test === 'upgrade') {
      assertUsageRetained(dataDir);
      assert.deepEqual(installed, await appManifest(artifact.stage), '升级后程序文件夹的文件清单或内容与新版样本不一致');
    } else {
      assert.equal(hashes.after, hashes.before, '旧版程序文件夹的哈希改变了');
    }
    const residue = (await readdir(root)).filter((name) => name.startsWith('.tokendock-update-'));
    assert.deepEqual(residue, [], '程序文件夹上一级有更新残留目录');
  } catch (error) {
    record(error);
  } finally {
    try { appLog = await readLog(logFile); } catch (error) { record(error); }
    if (urls) await urls.stop();
    if (appStarted) {
      try { await stopApps(appDir); } catch (error) { record(error); }
    }
    if (aclSid && /^\*S-\d+(?:-\d+)+$/.test(aclSid)) {
      try { await icacls([root, '/remove:d', aclSid]); } catch (error) { record(error); }
    }
    try { await removeRunDir(root); } catch (error) {
      record(`临时目录未能删掉：${root}（${error.code ?? error.name}）`);
    }
  }

  const result = {
    scenario: test, ok: problems.length === 0, installedVersion, hashes,
    elapsedMs: Math.round(performance.now() - start), requests, problems,
  };
  await writeFile(join(verifyOut, test + '.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  await writeFile(join(verifyOut, test + '.log'), scrubHome(appLog) + problems.join('\n') + '\n', 'utf8');
  console.log(`${test} ${result.ok ? '通过' : '失败'}，A ${requests.A.total} 个请求，B ${requests.B.total} 个请求`);
  return result.ok;
}

async function main() {
  const requested = process.argv[2] ?? 'all';
  assert(process.platform === 'win32' && systemRoot && /^[a-z]:[\\/]/i.test(systemRoot), '核对脚本需要 Windows');
  assert(requested === 'all' || scenarios.includes(requested), `可用场景：${[...scenarios, 'all'].join('、')}`);
  const archive = asarPath(packaged);
  const testBuild = listPackage(archive).some((file) => {
    const name = file.split(sep).join('/');
    return /^\/out\/main\/.+\.js$/.test(name) &&
      extractFile(archive, name.slice(1).split('/').join(sep)).includes('TOKENDOCK_UPDATE_TEST_URL');
  });
  assert(testBuild, '请先用 TOKENDOCK_UPDATE_TEST_BUILD=1 打测试包');
  const oldVersion = readVersion(packaged);
  await mkdir(verifyOut, { recursive: true });

  const fixtures = makeRunDir(tempPrefix + '附件-');
  const archives = new Map();
  function getArchive(broken) {
    if (!archives.has(broken)) archives.set(broken, buildArchive(fixtures, broken));
    return archives.get(broken);
  }
  try {
    for (const test of requested === 'all' ? scenarios : [requested]) {
      if (!await runScenario(test, oldVersion, () => getArchive(test === 'rollback'))) process.exitCode = 1;
    }
  } finally {
    try { await removeRunDir(fixtures); } catch (error) {
      console.error(scrubHome(`临时附件目录未能删掉：${fixtures}（${error.code ?? error.name}）`));
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  console.error(scrubHome(error.message));
  process.exitCode = 1;
});
