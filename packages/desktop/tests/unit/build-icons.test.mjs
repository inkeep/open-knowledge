import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  cleanupBuilderFixtures,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper.ts';

const requireModule = createRequire(import.meta.url);
const stackTraceHook = Error.prepareStackTrace;
const stackTraceLimit = Error.stackTraceLimit;
const { LinuxPackager, Packager, WinPackager } = requireModule('electron-builder');
Error.prepareStackTrace = stackTraceHook;
Error.stackTraceLimit = stackTraceLimit;

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let fixture;

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'ok-build-icons-'));
  vi.stubEnv('ELECTRON_BUILDER_ICONS_TOOLSET_DIR', join(fixture, 'unavailable-toolset'));
});

afterEach(async () => {
  await cleanupBuilderFixtures();
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

function baseConfig() {
  return parse(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'));
}

async function releaseConfig(variant) {
  const { fixture: built, result } = await runBuilder(
    ['--win'],
    0,
    false,
    process.platform,
    variant,
  );
  expect(result.status, result.stderr).toBe(0);
  return parse(readFileSync(join(built, '.variant-build/electron-builder.yml'), 'utf8'));
}

async function resolveIcon(config, platform, format) {
  const configPath = join(fixture, 'icon-config.yml');
  writeFileSync(
    configPath,
    stringify({ ...config, directories: { ...config.directories, output: fixture } }),
  );
  const packager = new Packager({ projectDir: desktopRoot, config: configPath });
  await packager.validateConfig();
  const target = platform === 'win' ? new WinPackager(packager) : new LinuxPackager(packager);
  return target.resolveIcon([target.platformSpecificBuildOptions.icon], [], format);
}

describe('Windows build icons', () => {
  test.each([
    ['direct Windows', null, 'icon'],
    ['stable Windows release', 'stable', 'icon'],
    ['beta Windows release', 'beta', 'icon-beta'],
    ['legacy-beta Windows release', 'legacy-beta', 'icon'],
  ])('resolves the %s icon without a conversion tool', async (_label, variant, asset) => {
    const config = variant === null ? baseConfig() : await releaseConfig(variant);
    await expect(resolveIcon(config, 'win', 'ico')).resolves.toEqual([
      { file: join(desktopRoot, `build/${asset}.ico`), size: 256 },
    ]);
  });
});

const HICOLOR_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];

function pngSize(file) {
  const bytes = readFileSync(file);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('Linux build icons', () => {
  test.each([
    ['direct Linux', null, 'linux-icons'],
    ['stable Linux release', 'stable', 'linux-icons'],
    ['beta Linux release', 'beta', 'linux-icons-beta'],
    ['legacy-beta Linux release', 'legacy-beta', 'linux-icons'],
  ])(
    'resolves every hicolor size for the %s icon without a conversion tool',
    async (_label, variant, folder) => {
      const config = variant === null ? baseConfig() : await releaseConfig(variant);
      const expected = HICOLOR_SIZES.map((size) => ({
        file: join(desktopRoot, `build/${folder}/${size}x${size}.png`),
        size,
      }));
      await expect(resolveIcon(config, 'linux', 'set')).resolves.toEqual(expected);
      for (const { file, size } of expected) {
        expect(pngSize(file), file).toEqual({ width: size, height: size });
      }
    },
  );
});
