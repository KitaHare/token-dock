// 给 KitaHare 的 macOS 更新驱动契约：
// preflight 检查是否发生 App Translocation，以及 .app 所在目录能否写入。
// extractAndVerify 可以用 core/update/zip-extract.ts。它会拒绝符号链接，
// 如果 Mac 的 zip 里需要符号链接，改用 ditto -xk，并核对解出的包。
// launchApplyHelper 负责退出后替换 .app、清除隔离标记、启动新版并在失败时回滚。
// cleanupStale 清理前次留下的工作目录、备份、替换助手和就绪标记。
import { MAC_ARM64_ASSET } from '../../core/update/release';
import type { PlatformUpdateDriver } from '../update/driver';

async function unsupported(): Promise<never> {
  throw new Error('macOS 还不支持');
}

export function createDarwinUpdateDriver(): PlatformUpdateDriver {
  return {
    supported: false,
    assetName: MAC_ARM64_ASSET,
    preflight: unsupported,
    extractAndVerify: unsupported,
    launchApplyHelper: unsupported,
    cleanupStale: unsupported,
  };
}
