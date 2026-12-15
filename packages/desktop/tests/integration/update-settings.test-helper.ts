import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { OutgoingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import { onTestFinished, vi } from 'vitest';
import type { UpdaterLike } from '../../src/main/auto-updater.ts';
import { createDesktopPersonalSettings } from '../../src/main/desktop-personal-settings.ts';

export function startCloudUpdateSettings(contents?: string): {
  file: string;
  paths: ReturnType<typeof backgroundHostPaths>;
  settings: ReturnType<typeof createDesktopPersonalSettings>;
} {
  const home = mkdtempSync(join(tmpdir(), 'update-settings-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  const file = join(paths.stateRoot, 'settings.yml');
  mkdirSync(paths.stateRoot, { recursive: true });
  if (contents !== undefined) writeFileSync(file, contents);
  const settings = createDesktopPersonalSettings({
    paths,
    hasDeviceAuthority: true,
    applyTheme() {},
    applyLanguage() {},
    applySpelling() {},
    refreshMenu() {},
    translate: (text) => text,
  });
  settings.start();
  return { paths, file, settings };
}

export class FakeUpdater extends EventEmitter implements UpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  channel: string | null = null;
  allowPrerelease = true;
  allowDowngrade = true;
  forceDevUpdateConfig = false;
  requestHeaders: OutgoingHttpHeaders | null = null;
  setFeedURL = vi.fn((_urlOrOptions: Parameters<UpdaterLike['setFeedURL']>[0]) => {});
  checkForUpdates = vi.fn(() => Promise.resolve(undefined));
  downloadUpdate = vi.fn(() => Promise.resolve([] as unknown[]));
  quitAndInstall = vi.fn(() => {});
  override off(event: string, listener: (...args: never[]) => void): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }
}
