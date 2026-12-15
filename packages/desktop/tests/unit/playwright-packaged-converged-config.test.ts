import assert from 'node:assert/strict';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONVERGED_SMOKE,
  CONVERGED_SMOKE_TEST_TIMEOUT_MS,
  PACKAGED_CONVERGED_JSON_REPORT_PATH,
} from '../../playwright.packaged-converged.config';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const DESKTOP_ROOT = resolve(import.meta.dirname, '../..');
const PACKAGED_REPORT = resolve(DESKTOP_ROOT, 'test-results/desktop-smoke-packaged-results.json');
const UNPACKAGED_REPORT = resolve(DESKTOP_ROOT, 'test-results/desktop-smoke-results.json');
const CONVERGED_REPORT = resolve(DESKTOP_ROOT, PACKAGED_CONVERGED_JSON_REPORT_PATH);
const IGNORED_BY_PLATFORM = {
  darwin: ['**/window-chrome.e2e.ts', '**/last-window.e2e.ts'],
  win32: ['**/window-chrome.e2e.ts'],
  linux: [],
};
const CONFIG_STATES = (['darwin', 'win32', 'linux'] as const).flatMap((platform) =>
  [false, true].map((ci) => ({ platform, ci })),
);

function outputTree(outputDir: string | undefined): string {
  return resolve(DESKTOP_ROOT, outputDir ?? 'test-results');
}

function containsPath(outer: string, inner: string): boolean {
  const path = relative(outer, inner);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function configStrings(value: unknown, seen = new WeakSet<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap((item) => configStrings(item, seen));
}

function jsonReportPaths(reporter: unknown): string[] {
  if (!Array.isArray(reporter)) return [];
  return reporter.flatMap((entry) =>
    Array.isArray(entry) && entry[0] === 'json' && typeof entry[1]?.outputFile === 'string'
      ? [resolve(DESKTOP_ROOT, entry[1].outputFile)]
      : [],
  );
}

afterEach(() => {
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('playwright.packaged-converged.config', () => {
  it('selects the converged-host, platform window and last-window specs', async () => {
    expect([...CONVERGED_SMOKE]).toEqual([
      'converged-host.e2e.ts',
      'window-chrome.e2e.ts',
      'last-window.e2e.ts',
    ]);
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    expect(convergedConfig.testMatch).toEqual([
      '**/converged-host.e2e.ts',
      '**/window-chrome.e2e.ts',
      '**/last-window.e2e.ts',
    ]);
    const grep = convergedConfig.grep;
    expect(grep).toBeInstanceOf(RegExp);
    assert(grep instanceof RegExp);
    expect(grep.test('converged-host.e2e.ts any existing converged case')).toBe(true);
    expect(
      grep.test(
        'window-chrome.e2e.ts a main window applies the non-darwin chrome: solid background, overlay controls, hidden menu bar',
      ),
    ).toBe(true);
    expect(grep.test('window-chrome.e2e.ts app header layout')).toBe(false);
    expect(
      grep.test(
        'last-window.e2e.ts When the last main window closes on Windows and Linux with the icon off, the app ends',
      ),
    ).toBe(true);
    expect(
      grep.test(
        'last-window.e2e.ts When the last main window closes on Windows and Linux with the icon on, the app keeps running and a second launch opens a main window',
      ),
    ).toBe(true);
    expect(
      grep.test(
        `last-window.e2e.ts When the last main window closes on Windows and Linux with the icon on, quitting the app leaves the process running past its first wait, held by the tray-only program`,
      ),
    ).toBe(true);
    expect(
      grep.test(
        'last-window.e2e.ts When the last main window closes on Windows and Linux on Linux with no system tray, a start in the background opens a main window',
      ),
    ).toBe(true);
    expect(
      grep.test(
        'last-window.e2e.ts When the last main window closes on macOS the app keeps running, and the Dock opens a main window again',
      ),
    ).toBe(false);
    expect(grep.test('last-window.e2e.ts with the icon off, the app ends')).toBe(false);
  });

  it('runs the same test directory as the other packaged tiers', async () => {
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    expect(convergedConfig.testDir).toBe('./tests/smoke');
  });

  it('carries no globalSetup, which cannot describe a packaged bundle', async () => {
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    expect(convergedConfig.globalSetup).toBeUndefined();
  });

  it('does not retry, so a verdict counts every first attempt', async () => {
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    expect(convergedConfig.retries).toBe(0);
    expect(convergedConfig.workers).toBe(1);
    expect(convergedConfig.fullyParallel).toBe(false);
  });

  it("gives each case the packaged tier's CI budget unless the case sets its own", async () => {
    vi.stubEnv('CI', 'true');
    vi.resetModules();
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    const { default: packagedConfig } = await import('../../playwright.packaged.config');
    expect(CONVERGED_SMOKE_TEST_TIMEOUT_MS).toBe(150_000);
    expect(convergedConfig.timeout).toBe(CONVERGED_SMOKE_TEST_TIMEOUT_MS);
    expect(convergedConfig.timeout).toBe(packagedConfig.timeout);
  });

  it('writes its JSON report to a path no other desktop tier uses', async () => {
    expect(PACKAGED_CONVERGED_JSON_REPORT_PATH).not.toBe('test-results/desktop-smoke-results.json');
    expect(PACKAGED_CONVERGED_JSON_REPORT_PATH).not.toBe(
      'test-results/desktop-smoke-packaged-results.json',
    );
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    const json = (convergedConfig.reporter as [string, Record<string, unknown>][]).find(
      ([name]) => name === 'json',
    );
    expect(json?.[1]?.outputFile).toBe(PACKAGED_CONVERGED_JSON_REPORT_PATH);
  });

  it('writes its per-test artifacts to a tree no other desktop tier shares', async () => {
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    expect(convergedConfig.outputDir).toBe('test-results-packaged-converged');
  });

  it('keeps its reports and artifact tree out of every other tier, in every platform and CI state', async () => {
    const { default: convergedConfig } = await import('../../playwright.packaged-converged.config');
    const { default: unpackagedConfig } = await import('../../playwright.config');
    const { default: packagedConfig } = await import('../../playwright.packaged.config');
    const convergedTree = outputTree(convergedConfig.outputDir);
    const others = [packagedConfig, unpackagedConfig].map((config, index) => ({
      label: index === 0 ? 'packaged' : 'unpackaged',
      config,
    }));
    for (const value of configStrings(convergedConfig)) {
      expect(
        resolve(DESKTOP_ROOT, value),
        `the converged config value ${value} targets the packaged report`,
      ).not.toBe(PACKAGED_REPORT);
      expect(
        resolve(DESKTOP_ROOT, value),
        `the converged config value ${value} targets the unpackaged report`,
      ).not.toBe(UNPACKAGED_REPORT);
    }
    for (const { label, config } of others) {
      const otherTree = outputTree(config.outputDir);
      expect(
        containsPath(convergedTree, otherTree) || containsPath(otherTree, convergedTree),
        `the ${label} tree ${otherTree} and the converged tree ${convergedTree} must not nest`,
      ).toBe(false);
      expect(jsonReportPaths(config.reporter)).not.toContain(CONVERGED_REPORT);
      expect(jsonReportPaths(convergedConfig.reporter)).not.toContain(
        label === 'packaged' ? PACKAGED_REPORT : UNPACKAGED_REPORT,
      );
    }
  });

  it.each(CONFIG_STATES)(
    'stays one static tier on $platform with CI $ci',
    async ({ platform, ci }) => {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.stubEnv('CI', ci ? 'true' : '');
      vi.resetModules();
      const { default: convergedConfig } = await import(
        '../../playwright.packaged-converged.config'
      );
      expect(convergedConfig.projects).toBeUndefined();
      expect(convergedConfig.testIgnore).toEqual(IGNORED_BY_PLATFORM[platform]);
    },
  );
});
