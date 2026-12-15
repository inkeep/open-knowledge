import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { diagnoseCommand } from './commands/diagnose.ts';
import { collectReportBundle } from './report-bundle.ts';

describe.skipIf(process.platform === 'win32').each([
  { name: '0022', mask: 0o022, expected: 0o755 },
  { name: '0002', mask: 0o002, expected: 0o775 },
])('custom output directory modes (umask $name)', ({ mask, expected }) => {
  let fixtureDir: string;
  let brainDir: string;
  let outputRoot: string;
  let originalMask: number;

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'ok-custom-output-modes-'));
    originalMask = process.umask(mask);
    const home = join(fixtureDir, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    brainDir = join(fixtureDir, 'project');
    mkdirSync(brainDir);
    writeFileSync(join(brainDir, 'example.md'), '# Example\n');
    outputRoot = join(fixtureDir, 'shared-output');
    expect(process.umask(mask)).toBe(mask);
    const control = join(fixtureDir, 'umask-control');
    mkdirSync(control);
    expect(statSync(control).mode & 0o777).toBe(expected);
  });

  afterEach(() => {
    process.umask(originalMask);
    vi.unstubAllEnvs();
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  test.each(['standard', 'full'] as const)(
    'keeps every new %s report output parent at the umask default',
    async (level) => {
      const outputDir = join(outputRoot, 'support');
      const outputPath = join(outputDir, 'report.zip');

      const result = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        projectDir: brainDir,
        redact: true,
        outputPath,
        userLogsDir: join(fixtureDir, 'logs'),
        cachesDir: join(fixtureDir, 'caches'),
        diagnosticReportsDir: join(fixtureDir, 'diagnostic-reports'),
        bugReportsDir: join(fixtureDir, 'bug-reports'),
        osTerminationEvidenceDeps: { platform: 'aix' },
        readDesktopEnv: () => null,
      });

      expect(result.zipPath).toBe(outputPath);
      expect(statSync(outputPath).size).toBeGreaterThan(0);
      expect([statSync(outputRoot).mode & 0o777, statSync(outputDir).mode & 0o777]).toEqual([
        expected,
        expected,
      ]);
    },
  );

  test('keeps every new diagnose --output directory at the umask default', async () => {
    const outputDir = join(outputRoot, 'process');

    await diagnoseCommand().parseAsync(
      ['process', String(process.pid), '--no-inspector', '--output', outputDir],
      { from: 'user' },
    );

    expect(statSync(join(outputDir, 'metadata.json')).size).toBeGreaterThan(0);
    expect([statSync(outputRoot).mode & 0o777, statSync(outputDir).mode & 0o777]).toEqual([
      expected,
      expected,
    ]);
  });
});
