import { defineConfig } from '@playwright/test';

export const CONVERGED_SMOKE = [
  'converged-host.e2e.ts',
  'window-chrome.e2e.ts',
  'last-window.e2e.ts',
] as const;

type ConvergedSpec = (typeof CONVERGED_SMOKE)[number];

export type ConvergedLeg = 'macos' | 'windows' | 'linux';

export const CONVERGED_SMOKE_BY_LEG = {
  macos: ['converged-host.e2e.ts'],
  windows: ['converged-host.e2e.ts', 'last-window.e2e.ts'],
  linux: ['converged-host.e2e.ts', 'window-chrome.e2e.ts', 'last-window.e2e.ts'],
} as const satisfies Record<ConvergedLeg, readonly ConvergedSpec[]>;

export function convergedLegOf(platform: NodeJS.Platform): ConvergedLeg {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

const legSpecs: readonly ConvergedSpec[] = CONVERGED_SMOKE_BY_LEG[convergedLegOf(process.platform)];

export const PACKAGED_CONVERGED_JSON_REPORT_PATH =
  'test-results/desktop-smoke-converged-results.json';

export const CONVERGED_SMOKE_TEST_TIMEOUT_MS = 150_000;

export default defineConfig({
  captureGitInfo: { diff: false },
  testDir: './tests/smoke',
  outputDir: 'test-results-packaged-converged',
  testMatch: CONVERGED_SMOKE.map((file) => `**/${file}`),
  testIgnore: CONVERGED_SMOKE.filter((file) => !legSpecs.includes(file)).map(
    (file) => `**/${file}`,
  ),
  grep: /converged-host\.e2e\.ts|a main window applies the non-darwin chrome: solid background, overlay controls, hidden menu bar|When the last main window closes on Windows and Linux with the icon off, the app ends|When the last main window closes on Windows and Linux with the icon on, the app keeps running and a second launch opens a main window|When the last main window closes on Windows and Linux with the icon on, quitting the app leaves the process running past its first wait, held by the tray-only program|When the last main window closes on Windows and Linux on Linux with no system tray, a start in the background opens a main window/,
  timeout: CONVERGED_SMOKE_TEST_TIMEOUT_MS,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: [['list'], ['json', { outputFile: PACKAGED_CONVERGED_JSON_REPORT_PATH }]],
  use: {
    trace: 'retain-on-failure',
  },
});
