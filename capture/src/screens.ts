// Blacks out the sensitive boxes of each screenshot (solid fill, not blur: blur can be undone).
// Uses a headless Chromium page as the canvas, so there is no image library to install.
import { chromium } from 'playwright';
import type { Rect } from './har.ts';

export function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

export async function redactPngs(items: { png: Buffer; rects: Rect[]; dpr: number }[]): Promise<Buffer[]> {
  if (!items.length) return [];
  const browser = await chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    const out: Buffer[] = [];
    for (const it of items) {
      const { width, height } = pngSize(it.png);
      await page.setViewportSize({ width, height });
      const pad = 3 * it.dpr;
      const boxes = it.rects.map(r =>
        `<div style="position:absolute;left:${r.x * it.dpr - pad}px;top:${r.y * it.dpr - pad}px;width:${r.w * it.dpr + 2 * pad}px;height:${r.h * it.dpr + 2 * pad}px;background:#000"></div>`).join('');
      await page.setContent(`<html><body style="margin:0;position:relative;width:${width}px;height:${height}px;overflow:hidden">` +
        `<img style="display:block" src="data:image/png;base64,${it.png.toString('base64')}">${boxes}</body></html>`);
      await page.waitForFunction(() => { const i = document.images[0]; return !!i && i.complete; });
      out.push(await page.screenshot({ clip: { x: 0, y: 0, width, height }, type: 'png' }));
    }
    return out;
  } finally {
    await browser.close();
  }
}
