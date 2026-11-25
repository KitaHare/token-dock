// 从 glass-8-radius-clip.png 裁出下排四张卡片的右上角并放大，看圆角外面有没有方形模糊
'use strict';
const { app, nativeImage } = require('electron');
const path = require('node:path'); const fs = require('node:fs');
const OUT = path.resolve(__dirname, '../../evidence/spike');
app.whenReady().then(() => {
  const img = nativeImage.createFromPath(path.join(OUT, 'glass-8-radius-clip.png'));
  const sf = 2, W = 220;
  'ABCD'.split('').forEach((k, i) => {
    const x = Math.round((60 + i * 280 + W - 44) * sf), y = Math.round((460 - 4) * sf);
    fs.writeFileSync(path.join(OUT, `glass-8-corner-${k}.png`), img.crop({ x, y, width: 48 * sf, height: 48 * sf }).resize({ width: 288, quality: 'good' }).toPNG());
  });
  app.quit();
});
