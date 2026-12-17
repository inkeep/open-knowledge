import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  checkedBuild,
  compiledBuildId,
  desktopBuildInputs,
  readVerifiedDesktopBuild,
} from './desktop-build-config.ts';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const env = {
  OK_CLOUD_ORIGIN: '',
  OK_DESKTOP_VARIANT: '',
  OK_DESKTOP_SIMULATE_OFFLINE: '',
  OK_DESKTOP_BUILD_PURPOSE: '',
  BUILD_VERSION: '',
  GITHUB_SHA: '',
};

function builtDesktop() {
  const root = mkdtempSync(join(tmpdir(), 'ok-desktop-build-id-'));
  roots.push(root);
  const desktop = join(root, 'desktop');
  const main = join(desktop, 'out/main');
  const cli = join(root, 'cli/dist');
  mkdirSync(main, { recursive: true });
  mkdirSync(cli, { recursive: true });
  copyFileSync(join(import.meta.dirname, '../package.json'), join(desktop, 'package.json'));
  writeFileSync(join(main, 'index.js'), 'export default "main";');
  writeFileSync(join(cli, 'cli.mjs'), 'export default "host v1";');
  writeFileSync(join(cli, 'host-chunk.mjs'), 'export const host = 1;');
  const { bytes } = checkedBuild(
    'self',
    desktopBuildInputs('build', 'self', env, desktop),
    compiledBuildId(main, cli),
  );
  writeFileSync(join(main, 'desktop-build.json'), bytes);
  return { desktop, main, cli };
}

test('a rebuild that changes only the background host code changes the build ID', () => {
  const { main, cli } = builtDesktop();
  const before = compiledBuildId(main, cli);
  writeFileSync(join(cli, 'host-chunk.mjs'), 'export const host = 2;');
  const after = compiledBuildId(main, cli);
  expect(after).toMatch(/^[0-9a-f]{64}$/);
  expect(after).not.toBe(before);
});

test('packaging accepts the app it built and refuses it once only the host code was rebuilt', () => {
  const { desktop, cli } = builtDesktop();
  expect(() => readVerifiedDesktopBuild('self', env, desktop)).not.toThrow();
  writeFileSync(join(cli, 'cli.mjs'), 'export default "host v2";');
  expect(() => readVerifiedDesktopBuild('self', env, desktop)).toThrow();
});
