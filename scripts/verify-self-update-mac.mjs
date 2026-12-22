// macOS 真机核对（Apple Silicon arm64）。使用独立临时 HOME 与数据目录，不干扰正在运行的 TokenDock。
// 打测试包并运行：
//   TOKENDOCK_UPDATE_TEST_BUILD=1 npm run package
//   node scripts/verify-self-update-mac.mjs [场景名|all]
// 可用 TOKENDOCK_VERIFY_APP 指定测试 .app 路径（默认 release/TokenDock-darwin-arm64/TokenDock.app）。
// VERIFY_OUT 默认 ../evidence/darwin-self-update/e2e。结果只存本机，不提交。
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, readFile, readdir, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createPackageWithOptions, extractAll, extractFile, getRawHeader, listPackage, uncache } from '@electron/asar';
import { makeRunDir, scrubHome } from './lib/script-privacy.mjs';

const program = resolve(import.meta.dirname, '..');
const packagedApp = resolve(process.env['TOKENDOCK_VERIFY_APP'] || join(program, 'release', 'TokenDock-darwin-arm64', 'TokenDock.app'));
const verifyOut = resolve(process.env['VERIFY_OUT'] || join(program, '..', 'evidence', 'darwin-self-update', 'e2e'));
const assetName = 'TokenDock-mac-arm64.zip';
const checksumName = `${assetName}.sha256`;
const targetVersion = '9.9.9';
const latestPath = '/repos/weit0529/token-dock/releases/latest';
const downloadPath = '/weit0529/token-dock/releases/download/';
const tempPrefix = '更新 测试-mac-';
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

function asarPath(appDir) {
  return join(appDir, 'Contents', 'Resources', 'app.asar');
}

function exePath(appDir) {
  return join(appDir, 'Contents', 'MacOS', 'TokenDock');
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

async function copyApp(srcApp, destApp) {
  await exec('/usr/bin/ditto', ['--norsrc', '--noqtn', srcApp, destApp], { timeout: 60_000 });
}

async function appManifest(appDir) {
  const manifest = [];
  async function walk(dir, prefix) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = join(dir, entry.name);
      const name = prefix + entry.name;
      const info = await lstat(file);
      if (info.isSymbolicLink()) {
        manifest.push(['symlink', name, await readlink(file)]);
      } else if (info.isDirectory()) {
        manifest.push(['dir', name]);
        await walk(file, name + '/');
      } else {
        assert(info.isFile(), `程序包内出现非常规文件：${name}`);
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

async function patchInfoPlist(plistFile, version, asarHeaderHash) {
  let xml = await readFile(plistFile, 'utf8');
  xml = xml.replace(
    /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
    `$1${version}$2`,
  );
  xml = xml.replace(
    /(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/,
    `$1${version}$2`,
  );
  xml = xml.replace(
    /(<key>Resources\/app\.asar<\/key>[\s\S]*?<key>hash<\/key>\s*<string>)[^<]*(<\/string>)/,
    `$1${asarHeaderHash}$2`,
  );
  await writeFile(plistFile, xml, 'utf8');
}

async function buildArchive(root, broken) {
  const bundle = join(root, broken ? 'rollback' : 'upgrade');
  const stageRoot = join(bundle, 'stage');
  const stageApp = join(stageRoot, 'TokenDock.app');
  const unpacked = join(bundle, 'asar');
  await mkdir(stageRoot, { recursive: true });
  await copyApp(packagedApp, stageApp);

  const archive = asarPath(stageApp);
  extractAll(archive, unpacked);
  const packageJson = join(unpacked, 'package.json');
  const metadata = JSON.parse(await readFile(packageJson, 'utf8'));
  await writeFile(packageJson, JSON.stringify({ ...metadata, version: targetVersion }), 'utf8');
  if (broken) {
    const entry = join(unpacked, 'out', 'main', 'index.js');
    await writeFile(entry, 'process.exit(3);\n' + await readFile(entry, 'utf8'), 'utf8');
  }
  await createPackageWithOptions(unpacked, archive, { unpack: '**/*.node' });
  uncache(archive);
  const headerHash = createHash('sha256').update(getRawHeader(archive).headerString).digest('hex');
  await patchInfoPlist(join(stageApp, 'Contents', 'Info.plist'), targetVersion, headerHash);
  if (!broken) {
    await writeFile(join(stageApp, 'Contents', 'Resources', 'verify-new-build.txt'), `TokenDock ${targetVersion}\n`, 'utf8');
  }
  await writeFile(join(stageRoot, 'TokenDock-LICENSE.txt'), 'MIT\n', 'utf8');
  await writeFile(join(stageRoot, 'TokenDock-README.md'), '# TokenDock\n', 'utf8');

  const zip = join(bundle, assetName);
  await exec('/usr/bin/zip', ['-r', '-y', '-q', zip, '.'], { cwd: stageRoot, timeout: 180_000 });
  const sum = await sha256(zip);
  const checksum = `${sum}  ${assetName}\n`;
  await writeFile(join(bundle, checksumName), checksum, 'utf8');
  return { zip, size: (await stat(zip)).size, checksum, stageApp };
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

async function startOld(appDir, dataDir, tempDir, urls, { autostart = true } = {}) {
  const home = join(dataDir, 'home');
  await mkdir(join(home, 'Library', 'Application Support'), { recursive: true });
  const env = {
    PATH: process.env['PATH'] || '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: home,
    TMPDIR: tempDir,
    TOKENDOCK_DATA_DIR: dataDir,
    TOKENDOCK_UPDATE_TEST_URL: urls.apiUrl,
    TOKENDOCK_UPDATE_TEST_ASSET_URL: urls.assetUrl,
    TOKENDOCK_UPDATE_TEST_AUTOSTART: autostart ? '1' : '0',
  };
  Object.defineProperty(env, 'NODE_V8_COVERAGE', { value: undefined });
  const child = spawn(exePath(appDir), [], { cwd: appDir, env, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return child;
}

async function stopApps(appDir) {
  const { stdout } = await exec('/bin/ps', ['-ww', '-axo', 'pid=,comm=']).catch(() => ({ stdout: '' }));
  const prefix = `${appDir}/Contents/`;
  const pids = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    const space = trimmed.indexOf(' ');
    if (space <= 0) continue;
    const pid = Number(trimmed.slice(0, space));
    const comm = trimmed.slice(space).trim();
    if (Number.isInteger(pid) && pid > 0 && comm.includes(prefix.replace(/^\/private/, ''))) {
      pids.push(pid);
    }
  }
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  if (pids.length === 0) return;
  await delay(500);
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  await delay(200);
}

async function removeRunDir(root) {
  const path = resolve(root);
  assert(dirname(path) === resolve(tmpdir()) && basename(path).startsWith(tempPrefix), '清理目录必须位于本次核对的临时路径');
  await chmod(path, 0o755).catch(() => {});
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function runScenario(test, oldVersion, getArchive) {
  const root = makeRunDir(tempPrefix);
  const appDir = join(root, 'TokenDock.app');
  const dataDir = join(root, 'data');
  const tempDir = join(root, 'temp');
  const logFile = join(dataDir, 'app.log');
  const requests = { A: { total: 0, latest: 0, redirects: 0 }, B: { total: 0, checksum: 0, zip: 0 } };
  const problems = [];
  const start = performance.now();
  let urls;
  let appStarted = false;
  let appLog = '';
  let hashes;
  let installedVersion;
  const record = (error) => problems.push(scrubHome(error?.message ?? error));
  try {
    const artifact = await getArchive();
    await copyApp(packagedApp, appDir);
    await mkdir(dataDir);
    await mkdir(tempDir);
    await writeFile(join(dataDir, 'settings.json'), settings, 'utf8');
    const price = { input: 0, output: 0, cacheRead: null, cacheWrite: null, cacheWrite1h: null, maxInputTokens: null, longContext: null };
    await writeFile(join(dataDir, 'pricing-cache.json'), JSON.stringify({
      schemaVersion: 1, fetchedAt: Date.now(), models: { synthetic: price },
    }));
    if (test === 'mixed') await writeFile(join(appDir, 'notes.txt'), 'synthetic notes', 'utf8');
    const before = hashApp(await appManifest(appDir));
    urls = await serve(test, oldVersion, artifact, requests);
    if (test === 'readonly') {
      await chmod(root, 0o555);
    }
    if (test === 'upgrade') {
      const initializer = await startOld(appDir, dataDir, tempDir, urls, { autostart: false });
      appStarted = true;
      await waitForLog(logFile, (log) => log.includes('数据核心：近两天日志导入完成'), 30_000);
      const exited = initializer.exitCode === null && initializer.signalCode === null
        ? once(initializer, 'exit', { signal: AbortSignal.timeout(20_000) })
        : undefined;
      await Promise.all([stopApps(appDir), exited]);
      seedUsage(dataDir);
    }
    await startOld(appDir, dataDir, tempDir, urls);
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
    assert((await stat(exePath(appDir))).isFile(), 'TokenDock 可执行文件原路径丢失');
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
      assert.deepEqual(installed, await appManifest(artifact.stageApp), '升级后 .app 的文件清单、符号链接或内容与新版样本不一致');
    } else {
      assert.equal(hashes.after, hashes.before, '旧版 .app 的哈希改变了');
    }
    if (test === 'readonly') await chmod(root, 0o755);
    const residue = (await readdir(root)).filter((name) => name.startsWith('.tokendock-update-'));
    assert.deepEqual(residue, [], '程序包上一级有更新残留目录');
  } catch (error) {
    record(error);
  } finally {
    try { appLog = await readLog(logFile); } catch (error) { record(error); }
    if (urls) await urls.stop();
    if (appStarted) {
      try { await stopApps(appDir); } catch (error) { record(error); }
    }
    try { await chmod(root, 0o755); } catch { /* ignore */ }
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
  console.log(`${test} ${result.ok ? '通过' : '失败'}，A ${requests.A.total} 个请求，B ${requests.B.total} 个请求（${result.elapsedMs} ms）`);
  if (problems.length > 0) console.error('  问题:', problems.join('; '));
  return result.ok;
}

async function main() {
  const requested = process.argv[2] ?? 'all';
  assert(process.platform === 'darwin' && process.arch === 'arm64', '核对脚本需要 Apple Silicon macOS');
  assert(requested === 'all' || scenarios.includes(requested), `可用场景：${[...scenarios, 'all'].join('、')}`);
  const archive = asarPath(packagedApp);
  const testBuild = listPackage(archive).some((file) => {
    const name = file.split(sep).join('/');
    return /^\/out\/main\/.+\.js$/.test(name) &&
      extractFile(archive, name.slice(1).split('/').join(sep)).includes('TOKENDOCK_UPDATE_TEST_URL');
  });
  assert(testBuild, '请先用 TOKENDOCK_UPDATE_TEST_BUILD=1 打测试包');
  const oldVersion = readVersion(packagedApp);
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
