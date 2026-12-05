// The install icons (rework 2026-12, lane L10), rasterised from app/public/favicon.svg with Playwright's Chromium
// into app/public/icons/. The PNGs are committed; run this again only when the favicon changes:
//
//   node scripts/build-icons.mjs
//
// The glyph is the favicon's own question mark in its light colours (the brand blue), on the light surface
// (tokens.css --palette-light-surface-1):
//   icon-192.png, icon-512.png  "any": a rounded tile with transparent corners, the glyph at 66 %;
//   maskable-512.png            "maskable": full bleed, the glyph at 50 %, so its box (diagonal 71 %) sits inside
//                               the 80 % safe circle whatever shape the launcher cuts;
//   apple-touch-180.png         full bleed (iOS rounds it itself), the glyph at 60 %.
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SURFACE = '#fbfcfe';
const OUT = resolve(ROOT, 'app/public/icons');

/** @type {{ file: string, size: number, glyph: number, radius: number }[]} */
export const ICONS = [
  { file: 'icon-192.png', size: 192, glyph: 0.66, radius: 0.22 },
  { file: 'icon-512.png', size: 512, glyph: 0.66, radius: 0.22 },
  { file: 'maskable-512.png', size: 512, glyph: 0.5, radius: 0 },
  { file: 'apple-touch-180.png', size: 180, glyph: 0.6, radius: 0 },
];

async function main() {
  const svg = readFileSync(resolve(ROOT, 'app/public/favicon.svg'));
  const src = `data:image/svg+xml;base64,${svg.toString('base64')}`;
  await mkdir(OUT, { recursive: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ colorScheme: 'light', deviceScaleFactor: 1 });
    const page = await context.newPage();
    for (const icon of ICONS) {
      const g = Math.round(icon.size * icon.glyph);
      await page.setViewportSize({ width: icon.size, height: icon.size });
      await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">
<div style="width:${icon.size}px;height:${icon.size}px;display:grid;place-items:center;background:${SURFACE};border-radius:${icon.radius * 100}%">
<img src="${src}" width="${g}" height="${g}" alt="" style="display:block"></div></body></html>`);
      await page.locator('img').evaluate((img) => img.decode());
      await page.screenshot({ path: resolve(OUT, icon.file), omitBackground: true });
      console.log(`wrote app/public/icons/${icon.file} (${icon.size} px, glyph ${g} px)`);
    }
  } finally {
    await browser.close();
  }
}

await main();
