// 预加载脚本：界面能调用的主进程功能都从这里暴露为 window.tokendock。骨架阶段先空着，接口在 src/shared/contracts.ts 定死后补上。
import { contextBridge } from 'electron';

contextBridge.exposeInMainWorld('tokendock', {});
