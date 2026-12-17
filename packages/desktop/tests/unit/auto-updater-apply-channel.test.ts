import { describe, expect, test } from 'vitest';
import {
  applyChannelSettings,
  channelFromVersion,
  majorFromVersion,
  proxyFeedForVariant,
  proxyFeedSlugFor,
  UPDATE_PROXY_BASE,
} from '../../src/main/auto-updater.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';

interface Bag {
  channel: string | null;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
}

const blank = (allowPrerelease: boolean): Bag => {
  const updater: Bag = { channel: null, allowPrerelease, allowDowngrade: true };
  let channel: string | null = null;
  Object.defineProperty(updater, 'channel', {
    get: () => channel,
    set: (value: string) => {
      channel = value;
      updater.allowDowngrade = true;
    },
  });
  return updater;
};

describe('applyChannelSettings', () => {
  test('latest → channel=latest, allowPrerelease=false, allowDowngrade=false', () => {
    const u = blank(true);
    applyChannelSettings(u, 'latest');
    expect(u.channel).toBe('latest');
    expect(u.allowPrerelease).toBe(false);
    expect(u.allowDowngrade).toBe(false);
  });

  test('beta → channel=beta, allowPrerelease=true, allowDowngrade=false', () => {
    const u = blank(false);
    applyChannelSettings(u, 'beta');
    expect(u.channel).toBe('beta');
    expect(u.allowPrerelease).toBe(true);
    expect(u.allowDowngrade).toBe(false);
  });

  test('cloud → channel=cloud, allowPrerelease=true, allowDowngrade=false', () => {
    const u = blank(false);
    applyChannelSettings(u, 'cloud');
    expect(u.channel).toBe('cloud');
    expect(u.allowPrerelease).toBe(true);
    expect(u.allowDowngrade).toBe(false);
  });

  test('switch latest→beta→latest restores stable config (no auto-downgrade on either branch)', () => {
    const u = blank(true);
    applyChannelSettings(u, 'latest');
    expect(u).toEqual({ channel: 'latest', allowPrerelease: false, allowDowngrade: false });
    applyChannelSettings(u, 'beta');
    expect(u).toEqual({ channel: 'beta', allowPrerelease: true, allowDowngrade: false });
    applyChannelSettings(u, 'latest');
    expect(u).toEqual({ channel: 'latest', allowPrerelease: false, allowDowngrade: false });
  });
});

describe('channelFromVersion', () => {
  test('plain X.Y.Z → latest', () => {
    expect(channelFromVersion('0.4.0')).toBe('latest');
    expect(channelFromVersion('1.0.0')).toBe('latest');
    expect(channelFromVersion('12.34.56')).toBe('latest');
  });

  test('prerelease tag → beta (PRD-6633: feed mirrors the binary)', () => {
    expect(channelFromVersion('0.4.0-beta.36')).toBe('beta');
    expect(channelFromVersion('0.4.0-beta.1')).toBe('beta');
    expect(channelFromVersion('1.2.3-rc.0')).toBe('beta');
    expect(channelFromVersion('1.2.3-alpha')).toBe('beta');
  });

  test('cloud prerelease tag → cloud', () => {
    expect(channelFromVersion('0.77.0-cloud.1')).toBe('cloud');
    expect(channelFromVersion('0.77.0-cloud.12+sha.abc')).toBe('cloud');
  });

  test('build metadata is ignored', () => {
    expect(channelFromVersion('0.4.0+sha.abc')).toBe('latest');
    expect(channelFromVersion('0.4.0-beta.1+sha.abc')).toBe('beta');
  });

  test('unparseable / empty version falls back to latest (conservative default)', () => {
    expect(channelFromVersion('')).toBe('latest');
    expect(channelFromVersion('not-a-version')).toBe('latest');
    expect(channelFromVersion('0.4')).toBe('latest');
    expect(channelFromVersion(undefined as unknown as string)).toBe('latest');
  });
});

describe('majorFromVersion', () => {
  test('extracts the numeric major version from stable, prerelease, and build-metadata semver', () => {
    expect(majorFromVersion('0.89.18')).toBe(0);
    expect(majorFromVersion('0.89.18-beta.0')).toBe(0);
    expect(majorFromVersion('1.0.0')).toBe(1);
    expect(majorFromVersion('1.0.0-beta.0')).toBe(1);
    expect(majorFromVersion('12.34.56+sha.abc')).toBe(12);
  });

  test('returns null for empty or unparseable versions', () => {
    expect(majorFromVersion('')).toBeNull();
    expect(majorFromVersion('not-a-version')).toBeNull();
    expect(majorFromVersion('0.89')).toBeNull();
    expect(majorFromVersion(undefined as unknown as string)).toBeNull();
  });
});

describe('proxyFeedSlugFor', () => {
  test('keeps v0 and unparseable versions on the legacy v0 feed slugs', () => {
    expect(proxyFeedSlugFor('latest', '0.89.18')).toBe('stable');
    expect(proxyFeedSlugFor('latest', '0.0.0-unknown')).toBe('stable');
    expect(proxyFeedSlugFor('latest', '')).toBe('stable');
    expect(proxyFeedSlugFor('latest', 'not-a-version', 'beta-product')).toBe('stable');
    expect(proxyFeedSlugFor('beta', '0.89.18-beta.0')).toBe('beta');
    expect(proxyFeedSlugFor('beta', '0.89.18-beta.0', 'beta')).toBe('beta');
    expect(proxyFeedSlugFor('beta', '0.89.18-beta.0', 'beta-product')).toBe('beta-product');
  });

  test('routes v1 and later versions to the dedicated v1 feed slugs', () => {
    expect(proxyFeedSlugFor('latest', '1.0.0')).toBe('v1-stable');
    expect(proxyFeedSlugFor('latest', '1.2.3+sha.abc', 'beta-product')).toBe('v1-stable');
    expect(proxyFeedSlugFor('latest', '2.0.0')).toBe('v1-stable');
    expect(proxyFeedSlugFor('beta', '1.0.0-beta.0')).toBe('v1-beta');
    expect(proxyFeedSlugFor('beta', '1.0.0-beta.0', 'beta')).toBe('v1-beta');
    expect(proxyFeedSlugFor('beta', '1.0.0-beta.0', 'beta-product')).toBe('v1-beta-product');
  });

  test('returns null for cloud builds because no /updates/* route serves cloud', () => {
    expect(proxyFeedSlugFor('cloud', '0.77.0-cloud.2')).toBeNull();
    expect(proxyFeedSlugFor('cloud', '1.0.0-cloud.0')).toBeNull();
  });
});

describe('proxyFeedForVariant', () => {
  test('derives betaChannel from each desktop variant feedChannel', () => {
    expect(proxyFeedForVariant(DESKTOP_VARIANTS.stable)).toEqual({
      base: UPDATE_PROXY_BASE,
      channels: new Set(['beta', 'latest']),
      betaChannel: 'beta',
    });
    expect(proxyFeedForVariant(DESKTOP_VARIANTS['legacy-beta'])).toEqual({
      base: UPDATE_PROXY_BASE,
      channels: new Set(['beta', 'latest']),
      betaChannel: 'beta',
    });
    expect(proxyFeedForVariant(DESKTOP_VARIANTS.beta)).toEqual({
      base: UPDATE_PROXY_BASE,
      channels: new Set(['beta', 'latest']),
      betaChannel: 'beta-product',
    });
  });
});
