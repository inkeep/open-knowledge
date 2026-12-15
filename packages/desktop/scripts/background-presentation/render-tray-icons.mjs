#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import {
  MENU_ICON_ASSET_DIR,
  MENU_ICON_MANIFEST_FILE,
  menuIconManifest,
  menuIconPlan,
} from './menu-icon-assets.ts';
import {
  TRAY_ASSET_DIR,
  TRAY_MANIFEST_FILE,
  trayAssetManifest,
  trayAssetPlan,
} from './tray-assets.ts';

try {
  execFileSync('magick', ['-version'], { stdio: 'ignore' });
} catch {
  process.stderr.write(
    'render-tray-icons needs ImageMagick 7 (`magick` on PATH) to pack the Windows .ico files.\n',
  );
  process.exit(1);
}

async function rasterize(page, svg, size) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<body style="margin:0;background:transparent"><img style="display:block;width:${size}px;height:${size}px" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body>`,
  );
  await page.locator('img').evaluate((img) => img.decode());
  return page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}

const desktopDir = join(import.meta.dirname, '..', '..');
const trayDir = join(desktopDir, TRAY_ASSET_DIR);
const menuDir = join(desktopDir, MENU_ICON_ASSET_DIR);
const plan = trayAssetPlan();
const menuPlan = menuIconPlan();
const scratch = mkdtempSync(join(tmpdir(), 'ok-tray-'));
const staged = join(scratch, 'tray');
const stagedMenu = join(scratch, 'tray-menu');
let browser;
try {
  mkdirSync(staged);
  mkdirSync(stagedMenu);
  browser = await chromium.launch();
  const page = await browser.newPage();
  for (const asset of plan) {
    if (asset.format === 'png') {
      writeFileSync(join(staged, asset.file), await rasterize(page, asset.svg, asset.sizes[0]));
      continue;
    }
    const frames = [];
    for (const size of asset.sizes) {
      const frame = join(scratch, `${asset.file}-${size}.png`);
      writeFileSync(frame, await rasterize(page, asset.svg, size));
      frames.push(frame);
    }
    execFileSync('magick', [...frames, join(staged, asset.file)]);
  }
  writeFileSync(
    join(staged, TRAY_MANIFEST_FILE),
    `${JSON.stringify(
      trayAssetManifest(plan, (file) => readFileSync(join(staged, file))),
      null,
      2,
    )}\n`,
  );
  for (const asset of menuPlan)
    writeFileSync(join(stagedMenu, asset.file), await rasterize(page, asset.svg, asset.size));
  writeFileSync(
    join(stagedMenu, MENU_ICON_MANIFEST_FILE),
    `${JSON.stringify(
      menuIconManifest(menuPlan, (file) => readFileSync(join(stagedMenu, file))),
      null,
      2,
    )}\n`,
  );
  rmSync(trayDir, { recursive: true, force: true });
  cpSync(staged, trayDir, { recursive: true });
  rmSync(menuDir, { recursive: true, force: true });
  cpSync(stagedMenu, menuDir, { recursive: true });
} finally {
  await browser?.close();
  rmSync(scratch, { recursive: true, force: true });
}
process.stdout.write(
  `wrote ${readdirSync(trayDir).length} files in ${TRAY_ASSET_DIR} and ${readdirSync(menuDir).length} in ${MENU_ICON_ASSET_DIR}\n`,
);
