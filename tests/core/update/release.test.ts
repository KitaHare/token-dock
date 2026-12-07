import { describe, expect, it } from 'vitest';
import {
  ASSET_DOWNLOAD_PREFIX, WINDOWS_ASSET, compareVersions, isAllowedAssetUrl, isAllowedRedirect,
  parseLatestRelease, parseSha256File, parseVersion,
} from '../../../src/core/update/release';

const tag = 'v0.4.0';
const sha256Name = `${WINDOWS_ASSET}.sha256`;

function assetUrl(releaseTag: string, name: string): string {
  return `${ASSET_DOWNLOAD_PREFIX}${encodeURIComponent(releaseTag)}/${encodeURIComponent(name)}`;
}

function releaseJson(releaseTag = tag) {
  return {
    tag_name: releaseTag,
    draft: false,
    prerelease: false,
    assets: [
      { name: WINDOWS_ASSET, browser_download_url: assetUrl(releaseTag, WINDOWS_ASSET), size: 867 },
      { name: sha256Name, browser_download_url: assetUrl(releaseTag, sha256Name), size: 89 },
    ],
  };
}

describe('版本号', () => {
  it('按数字比较每一段并忽略开头的 v', () => {
    expect(parseVersion('v0.4.0')).toEqual([0, 4, 0]);
    expect(compareVersions([0, 3, 10], [0, 3, 2])).toBeGreaterThan(0);
    expect(compareVersions([0, 9, 20], [1, 0, 0])).toBeLessThan(0);
    expect(compareVersions([0, 4, 0], [0, 3, 100])).toBeGreaterThan(0);
    expect(compareVersions(parseVersion('v0.4.0')!, parseVersion('0.4.0')!)).toBe(0);
    expect(parseVersion('9007199254740991.0.0')).toEqual([Number.MAX_SAFE_INTEGER, 0, 0]);
  });

  it.each(['0.4.0-beta.1', '01.2.3', ' 0.4.0', '0.4.0\n', '0.4', '0.4.0.1', '0.4.0+build', '0.9007199254740992.0'])(
    '拒绝无效版本 %j', (text) => {
      expect(parseVersion('0.4.0')).toEqual([0, 4, 0]);
      expect(parseVersion(text)).toBeNull();
    });
});

describe('最新正式版', () => {
  it.each([tag, 'v0.5.0'])('返回标签 %s、去掉 v 的版本和两个附件', (releaseTag) => {
    const json = releaseJson(releaseTag);
    expect(parseLatestRelease({ ...json, assets: [null, {}, ...json.assets] }, WINDOWS_ASSET)).toEqual({
      kind: 'release',
      release: {
        tag: releaseTag,
        version: releaseTag.slice(1),
        zip: { name: WINDOWS_ASSET, url: assetUrl(releaseTag, WINDOWS_ASSET), size: 867 },
        sha256: { name: sha256Name, url: assetUrl(releaseTag, sha256Name), size: 89 },
      },
    });
  });

  it.each([
    ['0.5.0', '0.5.0'],
    ['v0.5', null],
    ['v0.5.0-beta', null],
  ] as const)('拒绝标签 %s，保留能解析的版本', (releaseTag, version) => {
    expect(parseLatestRelease(releaseJson(releaseTag), WINDOWS_ASSET)).toEqual({ kind: 'error', code: 'bad-release', version });
  });

  it.each(['draft', 'prerelease'] as const)('把 %s 当作没有正式版', (flag) => {
    const json = releaseJson();
    expect(parseLatestRelease(json, WINDOWS_ASSET).kind).toBe('release');
    expect(parseLatestRelease({ ...json, [flag]: true }, WINDOWS_ASSET)).toEqual({ kind: 'none' });
  });

  it.each([
    ['空值', null], ['数组', []], ['数字标签', { ...releaseJson(), tag_name: 4 }],
    ['无效版本', { ...releaseJson(), tag_name: 'v0.4.0-beta' }], ['草稿标志非布尔', { ...releaseJson(), draft: 0 }],
    ['预发布标志非布尔', { ...releaseJson(), prerelease: 'false' }], ['附件列表非数组', { ...releaseJson(), assets: {} }],
  ])('拒绝 %s', (_label, json) => {
    expect(parseLatestRelease(releaseJson(), WINDOWS_ASSET).kind).toBe('release');
    expect(parseLatestRelease(json, WINDOWS_ASSET)).toEqual({ kind: 'error', code: 'bad-release', version: null });
  });

  it.each([WINDOWS_ASSET, sha256Name])('报告缺失的附件 %s', (name) => {
    const json = releaseJson();
    expect(parseLatestRelease(json, WINDOWS_ASSET).kind).toBe('release');
    expect(parseLatestRelease({ ...json, assets: json.assets.filter((asset) => asset.name !== name) }, WINDOWS_ASSET))
      .toEqual({ kind: 'error', code: 'no-asset', version: '0.4.0' });
  });

  const zipUrl = assetUrl(tag, WINDOWS_ASSET);
  it.each([
    zipUrl.replace('/token-dock/', '/other-repository/'), zipUrl.replace(tag, 'v0.4.1'),
    zipUrl.replace('github.com', 'example.invalid'), `${zipUrl}?x=1`, zipUrl.replace('https://', 'http://'),
  ])('拒绝非原样附件地址 %s', (url) => {
    const json = releaseJson();
    expect(parseLatestRelease(json, WINDOWS_ASSET).kind).toBe('release');
    json.assets[0]!.browser_download_url = url;
    expect(parseLatestRelease(json, WINDOWS_ASSET)).toEqual({ kind: 'error', code: 'bad-release', version: '0.4.0' });
  });

  it.each([0, -1, 1.5, '100', 2 * 1024 ** 3 + 1])('拒绝无效 ZIP 大小 %j', (size) => {
    const json = releaseJson();
    expect(parseLatestRelease(json, WINDOWS_ASSET).kind).toBe('release');
    const assets = json.assets.map((asset) => asset.name === WINDOWS_ASSET ? { ...asset, size } : asset);
    expect(parseLatestRelease({ ...json, assets }, WINDOWS_ASSET))
      .toEqual({ kind: 'error', code: 'bad-release', version: '0.4.0' });
  });

  it('接受 ZIP 和校验文件的大小上限，拒绝多一个字节的校验文件', () => {
    const json = releaseJson();
    json.assets[0]!.size = 2 * 1024 ** 3;
    json.assets[1]!.size = 1024;
    expect(parseLatestRelease(json, WINDOWS_ASSET).kind).toBe('release');
    json.assets[1]!.size += 1;
    expect(parseLatestRelease(json, WINDOWS_ASSET)).toEqual({ kind: 'error', code: 'bad-release', version: '0.4.0' });
  });
});

describe('.sha256', () => {
  const hash = '1A2b'.repeat(16);
  const line = `${hash}  ${WINDOWS_ASSET}`;

  it('读取发版脚本、带 BOM 的文本和 sha256sum 的分隔符', () => {
    for (const text of [`${line}\n`, `\uFEFF${line} \t\r\n`, `${hash} ${WINDOWS_ASSET}`, `${hash} *${WINDOWS_ASSET}`]) {
      expect(parseSha256File(text, WINDOWS_ASSET)).toBe(hash.toLowerCase());
    }
  });

  it.each([
    `${hash}  wrong.zip`, line.slice(1), `  ${line}`, `${hash}\t${WINDOWS_ASSET}`, `${hash}   ${WINDOWS_ASSET}`,
    `${line}\n${line}`, `${line}\n\n`,
  ])('拒绝格式或文件名错误的校验文件 %j', (text) => {
    expect(parseSha256File(`${line}\n`, WINDOWS_ASSET)).toBe(hash.toLowerCase());
    expect(parseSha256File(text, WINDOWS_ASSET)).toBeNull();
  });
});

describe('下载地址白名单', () => {
  it('接受逐段编码的固定附件地址', () => {
    const name = '更新包,win-x64.zip';
    expect(isAllowedAssetUrl(assetUrl(tag, name), tag, name)).toBe(true);
    expect(isAllowedAssetUrl(`${ASSET_DOWNLOAD_PREFIX}${tag}/${name}`, tag, name)).toBe(false);
  });

  it.each(['/', '..', '%', '?', '#'])('拒绝标签或文件名里的 %s', (part) => {
    expect(isAllowedAssetUrl(assetUrl(tag, WINDOWS_ASSET), tag, WINDOWS_ASSET)).toBe(true);
    expect(isAllowedAssetUrl(assetUrl(`v0.4.0${part}x`, WINDOWS_ASSET), `v0.4.0${part}x`, WINDOWS_ASSET)).toBe(false);
    expect(isAllowedAssetUrl(assetUrl(tag, `app${part}x.zip`), tag, `app${part}x.zip`)).toBe(false);
  });

  it.each([
    'release-assets.githubusercontent.com', 'objects.githubusercontent.com',
    'objects-origin.githubusercontent.com', 'github-releases.githubusercontent.com', 'RELEASE-ASSETS.githubusercontent.com',
  ])('接受白名单主机 %s 和签名参数', (host) => {
    expect(isAllowedRedirect(`https://${host}/assets/123?signature=example`)).toBe(true);
  });

  it.each([
    'http://release-assets.githubusercontent.com/a', 'https://release-assets.githubusercontent.com:443/a',
    'https://user@release-assets.githubusercontent.com/a', 'https://@release-assets.githubusercontent.com/a',
    'https://release-assets.githubusercontent.com.evil.com/a', 'https://evil.com/release-assets.githubusercontent.com',
    'https://objects.githubusercontent.com@evil.com/a', 'https://release-assets%2egithubusercontent.com/a',
  ])('拒绝非白名单跳转 %s', (url) => {
    expect(isAllowedRedirect('https://release-assets.githubusercontent.com/a?signature=example')).toBe(true);
    expect(isAllowedRedirect(url)).toBe(false);
  });
});
