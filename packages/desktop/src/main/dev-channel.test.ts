import {
  type PackagedDesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { describe, expect, test } from 'vitest';
import { applyUnpackagedDevChannel, desktopProtocolScheme } from './dev-channel.ts';

const UNPACKAGED_ELECTRON = '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';

const VARIANT_PRODUCTS: readonly PackagedDesktopProductName[] = ['stable', 'beta', 'cloud'];

function productOfLaunch(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
  variantProduct: PackagedDesktopProductName,
  execPath = UNPACKAGED_ELECTRON,
): string {
  applyUnpackagedDevChannel(env, isPackaged, variantProduct);
  return resolveDesktopProductName(env, execPath);
}

describe('applyUnpackagedDevChannel', () => {
  test.each(VARIANT_PRODUCTS)('an unpackaged %s build runs as the dev channel', (variant) => {
    expect(productOfLaunch({}, false, variant)).toBe('dev');
  });

  test.each(['stable', 'beta', 'cloud'])(
    'an explicit OPENKNOWLEDGE_CHANNEL=%s still wins',
    (channel) => {
      const env: Record<string, string | undefined> = { OPENKNOWLEDGE_CHANNEL: channel };
      applyUnpackagedDevChannel(env, false, 'cloud');
      expect(env.OPENKNOWLEDGE_CHANNEL).toBe(channel);
    },
  );

  test.each(VARIANT_PRODUCTS)('a packaged %s app keeps resolving by its executable', (variant) => {
    for (const env of [{}, { OK_DESKTOP_E2E_SMOKE: '1' }]) {
      const launchEnv: Record<string, string | undefined> = { ...env };
      applyUnpackagedDevChannel(launchEnv, true, variant);
      expect(launchEnv.OPENKNOWLEDGE_CHANNEL).toBeUndefined();
    }
  });

  test('the desktop smoke harness keeps the shipped identity of a Stable build', () => {
    const env: Record<string, string | undefined> = { OK_DESKTOP_E2E_SMOKE: '1' };
    expect(productOfLaunch(env, false, 'stable')).toBe('stable');
    expect(env.OPENKNOWLEDGE_CHANNEL).toBeUndefined();
  });

  test.each(VARIANT_PRODUCTS)(
    'the desktop smoke harness runs an unpackaged %s build as that product',
    (variant) => {
      expect(productOfLaunch({ OK_DESKTOP_E2E_SMOKE: '1' }, false, variant)).toBe(variant);
    },
  );

  test('a channel the smoke caller pins still wins over the build variant', () => {
    const env = { OK_DESKTOP_E2E_SMOKE: '1', OPENKNOWLEDGE_CHANNEL: 'stable' };
    expect(productOfLaunch(env, false, 'cloud')).toBe('stable');
  });
});

describe('desktopProtocolScheme', () => {
  test('a dev build claims openknowledge-dev, never Stable', () => {
    expect(desktopProtocolScheme(false, 'stable', { OPENKNOWLEDGE_CHANNEL: 'dev' })).toBe(
      'openknowledge-dev',
    );
  });

  test('an unpackaged build pinned to a channel uses that channel', () => {
    expect(desktopProtocolScheme(false, 'stable', { OPENKNOWLEDGE_CHANNEL: 'beta' })).toBe(
      'openknowledge-beta',
    );
  });

  test('an unpackaged smoke build with no channel pinned keeps its Cloud variant scheme', () => {
    expect(desktopProtocolScheme(false, 'cloud', { OK_DESKTOP_E2E_SMOKE: '1' })).toBe(
      'openknowledge-cloud',
    );
  });

  test('a Cloud smoke build claims the Cloud scheme once the harness gives it its product', () => {
    const env: Record<string, string | undefined> = { OK_DESKTOP_E2E_SMOKE: '1' };
    applyUnpackagedDevChannel(env, false, 'cloud');
    expect(desktopProtocolScheme(false, 'cloud', env)).toBe('openknowledge-cloud');
  });

  test('a packaged build keeps its variant scheme whatever the env says', () => {
    expect(desktopProtocolScheme(true, 'beta', { OPENKNOWLEDGE_CHANNEL: 'dev' })).toBe(
      'openknowledge-beta',
    );
  });
});

test('an unpackaged OSS build isolates its channel even in a vendor shell', () => {
  const env = { OPENKNOWLEDGE_CHANNEL: 'stable' };
  applyUnpackagedDevChannel(env, false, 'oss');
  expect(resolveDesktopProductName(env, UNPACKAGED_ELECTRON)).toBe('oss');
  expect(desktopProtocolScheme(false, 'oss', env)).toBe('openknowledge-oss');
});
