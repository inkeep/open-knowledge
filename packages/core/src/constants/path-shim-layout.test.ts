import { describe, expect, test } from 'vitest';
import {
  pathShimBinDir,
  pathShimBlockLabel,
  pathShimFishConfFileName,
  pathShimHomeDirName,
  pathShimMarkerPath,
  retiredPathShimBlockLabels,
  retiredPathShimFishConfFileNames,
} from './path-shim-layout.ts';

describe('path shim layout', () => {
  test('Stable lives under ~/.openknowledge and keeps its marker, block and fish file', () => {
    expect(pathShimHomeDirName('stable')).toBe('.openknowledge');
    expect(pathShimBinDir('stable', '/Users/a/')).toBe('/Users/a/.openknowledge/bin');
    expect(pathShimMarkerPath('stable', '/Users/a')).toBe(
      '/Users/a/Library/Application Support/OpenKnowledge/path-install.json',
    );
    expect(pathShimBlockLabel('stable')).toBe('openknowledge cli');
    expect(pathShimFishConfFileName('stable')).toBe('openknowledge.fish');
  });

  test('Beta lives under ~/.openknowledge-beta with its own block and fish file', () => {
    expect(pathShimHomeDirName('beta')).toBe('.openknowledge-beta');
    expect(pathShimBinDir('beta', '/Users/a')).toBe('/Users/a/.openknowledge-beta/bin');
    expect(pathShimMarkerPath('beta', '/Users/a')).toBe(
      '/Users/a/.openknowledge-beta/path-install.json',
    );
    expect(pathShimBlockLabel('beta')).toBe('openknowledge beta cli');
    expect(pathShimFishConfFileName('beta')).toBe('openknowledge-beta.fish');
  });

  test.each([
    ['stable', 'open-knowledge cli', 'open-knowledge.fish'],
    ['beta', 'open-knowledge beta cli', 'open-knowledge-beta.fish'],
    ['cloud', 'open-knowledge cloud cli', 'open-knowledge-cloud.fish'],
    ['dev', 'open-knowledge dev cli', 'open-knowledge-dev.fish'],
  ] as const)(
    '%s still recognizes the block and fish file the open-knowledge command wrote',
    (channel, label, fish) => {
      expect(retiredPathShimBlockLabels(channel)).toEqual([label]);
      expect(retiredPathShimFishConfFileNames(channel)).toEqual([fish]);
    },
  );
});

describe('Stable Linux marker layout', () => {
  test.each([
    [undefined, '/home/a/.config/OpenKnowledge/path-install.json'],
    ['', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['relative', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['../relative', '/home/a/.config/OpenKnowledge/path-install.json'],
    ['/settings', '/settings/OpenKnowledge/path-install.json'],
    ['/settings/', '/settings/OpenKnowledge/path-install.json'],
  ])('uses the Linux config directory for XDG_CONFIG_HOME=%s', (xdg, expected) => {
    expect(pathShimMarkerPath('stable', '/home/a', 'linux', xdg)).toBe(expected);
  });

  test('leaves macOS and isolated channels unchanged', () => {
    expect(pathShimMarkerPath('stable', '/Users/a', 'darwin', '/settings')).toBe(
      '/Users/a/Library/Application Support/OpenKnowledge/path-install.json',
    );
    expect(pathShimMarkerPath('beta', '/home/a', 'linux', '/settings')).toBe(
      '/home/a/.openknowledge-beta/path-install.json',
    );
    expect(pathShimMarkerPath('dev', '/home/a', 'linux', '/settings')).toBe(
      '/home/a/.openknowledge-dev/path-install.json',
    );
  });
});

test('OSS owns a new shim and has no previously installed block or fish file', () => {
  expect(pathShimBinDir('oss', '/home/a')).toBe('/home/a/.openknowledge-oss/bin');
  expect(pathShimMarkerPath('oss', '/home/a')).toBe('/home/a/.openknowledge-oss/path-install.json');
  expect(pathShimBlockLabel('oss')).toBe('openknowledge oss cli');
  expect(pathShimFishConfFileName('oss')).toBe('openknowledge-oss.fish');
  expect(retiredPathShimBlockLabels('oss')).toEqual([]);
  expect(retiredPathShimFishConfFileNames('oss')).toEqual([]);
});
