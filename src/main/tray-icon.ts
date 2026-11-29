// 托盘图标：两个同心圆环（外圈周额度、内圈 5 小时，和小条的样子一致），运行时画出来，不另放图片文件。
import { nativeImage, type NativeImage } from 'electron';

export function trayIcon(): NativeImage {
  const isMac = process.platform === 'darwin';
  const size = 32; // 16 逻辑像素 × 2 倍
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const rings = [
    { r: 13.5, w: 2.6 },
    { r: 8, w: 2.6 },
  ];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      let a = 0;
      let edge = 0;
      for (const ring of rings) {
        const dist = Math.abs(d - ring.r);
        a = Math.max(a, Math.min(1, Math.max(0, ring.w / 2 + 0.5 - dist)));
        // 外面一圈淡黑边，浅色任务栏上也看得见（macOS 模板图标由系统自动着浅/深色）
        edge = Math.max(edge, Math.min(1, Math.max(0, ring.w / 2 + 1.5 - dist)));
      }
      const i = (y * size + x) * 4;
      if (isMac) {
        // macOS 模板图：纯黑 + alpha，系统按菜单栏深浅自动反色
        buf[i] = 0;
        buf[i + 1] = 0;
        buf[i + 2] = 0;
        buf[i + 3] = Math.round(255 * a);
      } else {
        const alpha = Math.max(a, edge * 0.45);
        const white = alpha > 0 ? a / alpha : 0;
        const v = Math.round(255 * white);
        // BGRA，预乘
        buf[i] = Math.round(v * alpha);
        buf[i + 1] = Math.round(v * alpha);
        buf[i + 2] = Math.round(v * alpha);
        buf[i + 3] = Math.round(255 * alpha);
      }
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  if (isMac) img.setTemplateImage(true);
  return img;
}
