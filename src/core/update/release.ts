// 检查更新的纯算法部分（不依赖 Electron，好单测）：仓库常量、版本比较、GitHub Release JSON 和 .sha256 的解析、地址白名单。
// 第 13 轮 13-self-update，plan/13-self-update/PLAN.md 2.2、2.3。接口由主控定死（第 0 步），实现见派活单 dispatch/13-1-fetch.md。

/** 只认这个仓库（C-014）。 */
export const REPO_OWNER = 'weit0529';
export const REPO_NAME = 'token-dock';
/** 查最新正式版的接口（GitHub 自己排除草稿和预发布；没有正式版时返回 404）。 */
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
/** 「打开下载页面」打开的地址（R-037）。 */
export const RELEASE_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
/** 附件下载地址的固定前缀，后面只能是 `<标签>/<文件名>`。 */
export const ASSET_DOWNLOAD_PREFIX = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/`;
/** 附件下载时允许跳转到的主机（GitHub 官方文档列的 4 个附件域名，只许 HTTPS、不放通配，PLAN.md 第 1 节第 5 条）。 */
export const ALLOWED_REDIRECT_HOSTS: readonly string[] = Object.freeze([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'objects-origin.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);
/** 各平台的整合包名（和 scripts/make-release-zip.ps1、make-release-zip-mac.sh、release.yml 一致，不能改）。 */
export const WINDOWS_ASSET = 'TokenDock-win-x64.zip';
export const MAC_ARM64_ASSET = 'TokenDock-mac-arm64.zip';

/** 版本号三段数字；只认严格的 `X.Y.Z` 或 `vX.Y.Z`（不认预发布、构建号后缀，不认前导零以外的花样）。 */
export type Version = readonly [number, number, number];

export interface AssetInfo {
  name: string;
  /** 必须等于 `${ASSET_DOWNLOAD_PREFIX}${tag}/${name}`。 */
  url: string;
  /** 字节数，正整数。 */
  size: number;
}

export interface ReleaseInfo {
  /** 原样的标签，例如 `v0.4.0`。 */
  tag: string;
  /** 不带 v 的版本号，例如 `0.4.0`。 */
  version: string;
  zip: AssetInfo;
  sha256: AssetInfo;
}

export type ParsedRelease =
  | { kind: 'release'; release: ReleaseInfo }
  /** JSON 本身是草稿或预发布（GitHub 不该返回，防御性检查）：按「没有正式版」处理。 */
  | { kind: 'none' }
  | { kind: 'error'; code: 'bad-release' | 'no-asset'; version: string | null };

/** 解析版本号，不合格返回 null。 */
export function parseVersion(text: string): Version | null {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(text);
  if (!match) return null;

  const version: Version = [Number(match[1]), Number(match[2]), Number(match[3])];
  return version.every(Number.isSafeInteger) ? version : null;
}

/** a 比 b 新返回正数，相同返回 0，旧返回负数。 */
export function compareVersions(a: Version, b: Version): number {
  return Math.sign(a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAsset(asset: Record<string, unknown>, tag: string, name: string, maxBytes: number): AssetInfo | null {
  const { browser_download_url: url, size } = asset;
  if (typeof url !== 'string' || !isAllowedAssetUrl(url, tag, name)) return null;
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0 || size > maxBytes) return null;
  return { name, url, size };
}

/** 校验 `releases/latest` 的 JSON，挑出本平台的 zip 和 `<zip>.sha256`。 */
export function parseLatestRelease(json: unknown, assetName: string): ParsedRelease {
  const badRelease = { kind: 'error', code: 'bad-release', version: null } as const;
  if (!isRecord(json)) return badRelease;
  const { tag_name: tag, draft, prerelease, assets } = json;
  if (typeof tag !== 'string' || typeof draft !== 'boolean' || typeof prerelease !== 'boolean' || !Array.isArray(assets)) {
    return badRelease;
  }
  if (draft || prerelease) return { kind: 'none' };

  const version = parseVersion(tag)?.join('.') ?? null;
  if (version === null || !/^v\d+\.\d+\.\d+$/.test(tag)) return { ...badRelease, version };
  const sha256Name = `${assetName}.sha256`;
  const zipAsset = assets.find((asset: unknown) => isRecord(asset) && asset.name === assetName);
  const sha256Asset = assets.find((asset: unknown) => isRecord(asset) && asset.name === sha256Name);
  if (!zipAsset || !sha256Asset) return { kind: 'error', code: 'no-asset', version };

  const zip = parseAsset(zipAsset, tag, assetName, 2 * 1024 ** 3);
  const sha256 = parseAsset(sha256Asset, tag, sha256Name, 1024);
  if (!zip || !sha256) return { ...badRelease, version };
  return { kind: 'release', release: { tag, version, zip, sha256 } };
}

/** 解析 `.sha256` 文本（`<64 位十六进制>  <文件名>`），文件名必须等于 expectedName；返回小写哈希，不合格返回 null。 */
export function parseSha256File(text: string, expectedName: string): string | null {
  const line = text.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
  if (/[\r\n\u2028\u2029]/.test(line)) return null;

  const match = /^([a-f\d]{64})( .+)$/i.exec(line.trimEnd());
  if (!match) return null;
  const [, hash, suffix] = match;
  if (suffix !== ` ${expectedName}` && suffix !== `  ${expectedName}` && suffix !== ` *${expectedName}`) return null;
  return hash?.toLowerCase() ?? null;
}

/** 附件下载地址合不合格：必须正好是 `${ASSET_DOWNLOAD_PREFIX}${tag}/${name}`（核对原始字符串，不靠 URL 归一化）。 */
export function isAllowedAssetUrl(url: string, tag: string, name: string): boolean {
  const invalidSegment = /[/%?#]|\.\./;
  if (invalidSegment.test(tag) || invalidSegment.test(name)) return false;
  try {
    return url === `${ASSET_DOWNLOAD_PREFIX}${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
  } catch {
    return false;
  }
}

/** 跳转目标合不合格：https、主机在 ALLOWED_REDIRECT_HOSTS 里、没有用户名密码和端口（核对原始 authority）。 */
export function isAllowedRedirect(url: string): boolean {
  const host = /^https:\/\/([a-zA-Z0-9.-]+)(?=[/?#]|$)/.exec(url)?.[1]?.toLowerCase();
  if (!host || !ALLOWED_REDIRECT_HOSTS.includes(host)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === host
      && !parsed.username && !parsed.password && !parsed.port;
  } catch {
    return false;
  }
}
