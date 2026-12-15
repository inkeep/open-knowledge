import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SERVER_CRASH_LOG } from '@inkeep/openknowledge-core';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { LossCaptureRing, lossCaptureCurrentPath } from '@inkeep/openknowledge-server';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OsTerminationEvidenceDeps } from './diagnose/os-termination-evidence.ts';
import { collectReportBundle as collectReportBundleFromIndex } from './index.ts';
import { collectReportBundle } from './report-bundle.ts';
import type { LanguageMetadata } from './report-language.ts';

vi.mock('./diagnose/os-termination-evidence.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./diagnose/os-termination-evidence.ts')>();
  return {
    ...actual,
    collectOsTerminationEvidence: (deps?: OsTerminationEvidenceDeps) =>
      actual.collectOsTerminationEvidence(deps ?? { platform: 'aix' }),
  };
});

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'ok-report-test-'): string {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const realHome = process.env.HOME;
beforeAll(() => {
  process.env.HOME = mkdtempSync(resolve(tmpdir(), 'ok-report-test-home-'));
});
afterAll(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
});

afterEach(() => {
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

function writeAt(baseDir: string, relPath: string, body: string | Buffer): void {
  const full = join(baseDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

function listZipEntries(zipPath: string): string[] {
  const out = execSync(`unzip -Z1 ${JSON.stringify(zipPath)}`, { encoding: 'utf-8' });
  return out.split('\n').filter(Boolean);
}

function readZipEntry(zipPath: string, entry: string): string {
  return readZipEntryBuffer(zipPath, entry).toString('utf-8');
}

function readZipEntryBuffer(zipPath: string, entry: string): Buffer {
  const extractDir = makeTmpDir('ok-report-extract-');
  execSync(
    `unzip -q -o ${JSON.stringify(zipPath)} ${JSON.stringify(entry)} -d ${JSON.stringify(extractDir)}`,
  );
  return readFileSync(join(extractDir, entry));
}

function privacyScopeList(readme: string): string {
  const start = readme.indexOf('Scope: some collected logs are user-wide');
  expect(start).toBeGreaterThan(-1);
  return readme.slice(start, readme.indexOf('\n\n', start));
}

const SECRET = `ghp_${'a'.repeat(40)}`;
const TEST_BRAIN_KEY = 'local/brn_00000000-0000-4000-8000-000000000001';

function makeStandardBrainDir(): string {
  const brainDir = makeTmpDir();
  writeAt(brainDir, '.openknowledge/local/server.lock', '{"pid":1234}\n');
  writeAt(brainDir, '.openknowledge/local/last-spawn-error.log', 'spawn failed\n');
  writeAt(brainDir, '.openknowledge/local/logs/server-current.jsonl', '{"level":30}\n');
  return brainDir;
}

function makeFullBrainDir(): string {
  const brainDir = makeTmpDir();
  const span = JSON.stringify({
    name: 'doc.write',
    attributes: [{ key: 'doc.name', value: { stringValue: 'secret-notes/plan' } }],
  });
  const leak = JSON.stringify({ msg: `token ${SECRET}` });
  writeAt(brainDir, '.openknowledge/local/telemetry/spans-current.jsonl', `${span}\n${leak}\n`);
  writeAt(
    brainDir,
    '.openknowledge/local/logs/server-current.jsonl',
    '{"level":30,"msg":"boot"}\n',
  );
  return brainDir;
}

const STANDARD_PLANTS = {
  'logs/desktop.log': 'AKIAIOSFODNN7EXAMPLE',
  'local-logs/server-current.jsonl': SECRET,
  'lockdir/last-spawn-error.log': 'abcdefghijklmnopqrstuvwxyz0123456789',
  'lockdir/server.lock': 'hunter2',
  [`lockdir/${SERVER_CRASH_LOG}`]: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123',
  'note.txt': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.s5x8Qk3rTvW2pLmNq7Yz',
} as const satisfies Record<string, string>;

const PLANTED_NOTE = `it died right after I pasted ${STANDARD_PLANTS['note.txt']}`;

function makePlantedStandardBrain(): { projectDir: string; userLogsDir: string } {
  const brainDir = makeTmpDir();
  const userLogsDir = makeTmpDir();
  writeAt(
    userLogsDir,
    'desktop.log',
    `{"level":50,"msg":"assume-role ${STANDARD_PLANTS['logs/desktop.log']} denied"}\n`,
  );
  writeAt(
    brainDir,
    '.openknowledge/local/logs/server-current.jsonl',
    `{"level":50,"source":"renderer-console","msg":"push failed ${STANDARD_PLANTS['local-logs/server-current.jsonl']}"}\n`,
  );
  writeAt(
    brainDir,
    '.openknowledge/local/last-spawn-error.log',
    `spawn failed: Authorization: Bearer ${STANDARD_PLANTS['lockdir/last-spawn-error.log']}\n`,
  );
  writeAt(
    brainDir,
    '.openknowledge/local/server.lock',
    `{"pid":1234,"remote":"https://ci:${STANDARD_PLANTS['lockdir/server.lock']}@github.com/o/r.git"}\n`,
  );
  writeAt(
    brainDir,
    `.openknowledge/local/${SERVER_CRASH_LOG}`,
    `{"reason":"boot failed","env":"ANTHROPIC_API_KEY=${STANDARD_PLANTS[`lockdir/${SERVER_CRASH_LOG}`]}"}\n`,
  );
  return { projectDir: brainDir, userLogsDir };
}

describe('collectReportBundle — standard level', () => {
  test('packages the bug-report content set with level metadata in the summary', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
    });

    expect(zipPath).toBe(outputPath);
    expect(existsSync(zipPath)).toBe(true);
    const entries = listZipEntries(zipPath);
    expect(entries).toContain('lockdir/server.lock');
    expect(entries).toContain('lockdir/last-spawn-error.log');
    expect(entries).toContain('local-logs/server-current.jsonl');
    expect(entries).toContain('sysinfo.json');
    expect(entries).toContain('MANIFEST.json');
    expect(summary.level).toBe('standard');
    expect(summary.systemWide).toBe(false);
    expect(summary.projectSlug).toBe(TEST_BRAIN_KEY);
    expect(summary.files).toContain('lockdir/server.lock');
  });

  test('persists the note as note.txt, scrubbed and audited when redact is on', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      note: `crashed right after I pasted ${SECRET}`,
      redact: true,
      outputPath,
    });

    const note = readZipEntry(zipPath, 'note.txt');
    expect(note).not.toContain(SECRET);
    expect(note).toContain('[REDACTED-GH-PAT]');
    const manifest = JSON.parse(readZipEntry(zipPath, 'MANIFEST.json'));
    expect(manifest.files).toContain('note.txt');
    expect(summary.files).toContain('note.txt');
    const audit = summary.redactions.find((r) => r.file === 'note.txt');
    expect(audit?.patterns).toContain('github-pat');
    expect(summary.redactedLineCount).toBeGreaterThanOrEqual(1);
  });

  test('includes extra files byte-for-byte under extra/, never scrubbed', async () => {
    const brainDir = makeStandardBrainDir();
    const sourceDir = makeTmpDir();
    const minidump = Buffer.concat([
      Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0x00, 0xff, 0xfe]),
      Buffer.from(SECRET),
      Buffer.from([0x00, 0x01, 0x02]),
    ]);
    writeAt(sourceDir, 'crash.dmp', minidump);
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      extraFiles: [{ sourcePath: join(sourceDir, 'crash.dmp') }],
    });

    const bundled = readZipEntryBuffer(zipPath, 'extra/crash.dmp');
    expect(bundled.equals(minidump)).toBe(true);
    expect(summary.files).toContain('extra/crash.dmp');
  });

  test('canary: no planted credential survives in any standard-tier bundle artifact', async () => {
    const { projectDir: brainDir, userLogsDir } = makePlantedStandardBrain();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      note: PLANTED_NOTE,
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entries = listZipEntries(zipPath);
    for (const entry of Object.keys(STANDARD_PLANTS)) expect(entries).toContain(entry);

    const textEntries = entries.filter((e) => /\.(jsonl?|txt|log|lock|md)$/.test(e));
    for (const entry of textEntries) {
      const content = readZipEntry(zipPath, entry);
      for (const secret of Object.values(STANDARD_PLANTS)) {
        expect(`${entry}: ${content}`).not.toContain(secret);
      }
    }
    expect(summary.redactedLineCount).toBeGreaterThanOrEqual(Object.keys(STANDARD_PLANTS).length);
  });

  test('canary control: with the scrub off every planted credential lands verbatim', async () => {
    const { projectDir: brainDir, userLogsDir } = makePlantedStandardBrain();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      note: PLANTED_NOTE,
      redact: false,
      outputPath,
      userLogsDir,
    });

    for (const [entry, secret] of Object.entries(STANDARD_PLANTS)) {
      expect(readZipEntry(zipPath, entry)).toContain(secret);
    }
  });

  test('produces a system-wide bundle when projectDir is omitted', async () => {
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'cli.log', 'started\n');
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entries = listZipEntries(zipPath);
    expect(entries).toContain('logs/cli.log');
    expect(entries).toContain('sysinfo.json');
    expect(entries.some((e) => e.startsWith('lockdir/'))).toBe(false);
    expect(summary.systemWide).toBe(true);
    expect(summary.projectSlug).toBeNull();
  });

  test('scopes a report to a requested brain that has no folder', async () => {
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'cli.2026-07-28.log', '{"brain":"<no-brain>"}\n');
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir,
    });

    expect(summary.systemWide).toBe(false);
    expect(summary.projectSlug).toBe(TEST_BRAIN_KEY);
    expect(readZipEntry(zipPath, 'README.md')).toContain(`Project: ${TEST_BRAIN_KEY}`);
  });

  test('lists every collected user log as user-wide when a folder report asks for no brain', async () => {
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'cli.2026-07-28.log', '{"brain":"<no-brain>"}\n');
    writeAt(userLogsDir, 'desktop.2026-07-28.log', '{"runtime":"desktop"}\n');
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: null,
      redact: true,
      outputPath,
      userLogsDir,
    });

    expect(summary.logSelection).toBe('unscoped');
    const scope = privacyScopeList(readZipEntry(zipPath, 'README.md'));
    expect(scope).toContain('- logs/cli.2026-07-28.log');
    expect(scope).toContain('- logs/desktop.2026-07-28.log');
  });

  test('resolves the ShipIt install log from the caches dir and stages it under logs/', async () => {
    const cachesDir = makeTmpDir();
    writeAt(
      cachesDir,
      'com.inkeep.open-knowledge.ShipIt/ShipIt_stderr.log',
      'ShipIt: Failed to move bundle\n',
    );
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      cachesDir,
    });

    expect(listZipEntries(zipPath)).toContain('logs/ShipIt_stderr.log');
    expect(summary.files).toContain('logs/ShipIt_stderr.log');
    expect(readZipEntry(zipPath, 'logs/ShipIt_stderr.log')).toContain('Failed to move bundle');
  });
});

describe('collectReportBundle — full level', () => {
  test('carries a requested brain with no matching CLI logs into the full README', async () => {
    const brainDir = makeFullBrainDir();
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'cli.2026-07-28.log', '{"brain":"<no-brain>"}\n');
    writeAt(userLogsDir, 'desktop.2026-07-28.log', '{"runtime":"desktop"}\n');
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entries = listZipEntries(zipPath);
    expect(summary.projectSlug).toBe(TEST_BRAIN_KEY);
    expect(summary.logSelection).toBe('widened');
    expect(entries).toContain('logs/cli.2026-07-28.log');
    expect(entries).toContain('logs/desktop.2026-07-28.log');
    const readme = readZipEntry(zipPath, 'README.md');
    expect(readme).toContain(`Project: ${TEST_BRAIN_KEY}`);
    expect(readme).toContain('No CLI log mentioned the requested brain');
    expect(readme).toContain('every eligible log was collected');
    const scope = privacyScopeList(readme);
    expect(scope).toContain('- logs/cli.2026-07-28.log');
    expect(scope).toContain('- logs/desktop.2026-07-28.log');
  });

  test('produces the diagnose superset and omits unavailable pieces without error', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
    });

    const entries = listZipEntries(zipPath);
    expect(entries).toContain('manifest.json');
    expect(entries).toContain('telemetry/spans-current.jsonl');
    expect(entries).toContain('logs/server-current.jsonl');
    expect(entries).toContain('state/runtime.json');
    expect(entries).toContain('state/server-status.txt');
    expect(entries).not.toContain('state/shadow-head.txt');
    expect(entries).not.toContain('state/server.lock');
    expect(entries).not.toContain('state/agent-presence.json');
    const manifest = JSON.parse(readZipEntry(zipPath, 'manifest.json'));
    expect(manifest.schemaVersion).toBe(2);
    expect(manifest.serverStatus).toBe('not-running');
    const paths = manifest.files.map((f: { path: string }) => f.path);
    expect(paths).not.toContain('state/shadow-head.txt');
    expect(summary.level).toBe('full');
    expect(summary.systemWide).toBe(false);
    expect(summary.projectSlug).toBe(TEST_BRAIN_KEY);
    expect(summary.files).toEqual(paths);
  });

  test('carries the user-level logs the standard level collects, scrubbed', async () => {
    const brainDir = makeFullBrainDir();
    const userLogsDir = makeTmpDir();
    writeAt(
      userLogsDir,
      'desktop.2026-07-28.log',
      `${JSON.stringify({ subsystem: 'renderer', msg: 'app-shell render crash' })}\n${JSON.stringify({ msg: `token ${SECRET}` })}\n`,
    );
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entries = listZipEntries(zipPath);
    expect(entries).toContain('logs/desktop.2026-07-28.log');
    expect(summary.files).toContain('logs/desktop.2026-07-28.log');
    const body = readZipEntry(zipPath, 'logs/desktop.2026-07-28.log');
    expect(body).toContain('app-shell render crash');
    expect(body).not.toContain(SECRET);
  });

  test('carries the ShipIt install log the standard level collects', async () => {
    const cachesDir = makeTmpDir();
    writeAt(
      cachesDir,
      'com.inkeep.open-knowledge.ShipIt/ShipIt_stderr.log',
      `ShipIt: Failed to move bundle\ntoken ${SECRET}\n`,
    );
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      cachesDir,
    });

    expect(listZipEntries(zipPath)).toContain('logs/ShipIt_stderr.log');
    const shipIt = readZipEntry(zipPath, 'logs/ShipIt_stderr.log');
    expect(shipIt).toContain('Failed to move bundle');
    expect(shipIt).not.toContain(SECRET);
  });

  describe('macOS diagnostic reports', () => {
    const DEVICE_KEY = '03BEA1C8-0E42-2631-A65B-FB48F8C46739';
    const BOOT_SESSION = '2C1A7E44-9B3D-4A02-8F55-1D0C6E9B7A31';
    const SLEEP_WAKE = '7F2B9C10-4E5A-4B88-9C31-0A2D5E7F1B44';
    const INCIDENT_ID = '9D5B0E6B-1F0A-4E77-9A6E-6C7B2E0A0B11';

    function writeDiagnosticReport(
      dir: string,
      fileName: string,
      opts: { name: string; termination?: string; asi?: string },
    ): void {
      const header = JSON.stringify({
        app_name: opts.name,
        name: opts.name,
        bug_type: '309',
        timestamp: '2026-08-27 04:59:58.00 +0000',
      });
      const body = JSON.stringify({
        procName: opts.name,
        procPath: `/Users/test/Applications/${opts.name}.app/Contents/MacOS/${opts.name}`,
        crashReporterKey: DEVICE_KEY,
        bootSessionUUID: BOOT_SESSION,
        sleepWakeUUID: SLEEP_WAKE,
        incident_id: INCIDENT_ID,
        termination: {
          namespace: opts.termination ?? 'USER',
          code: 0,
          indicator: opts.termination ?? 'USER 0',
        },
        asi: { [opts.name]: [opts.asi ?? 'abort() called'] },
      });
      const raw = `${header}\n${body}\n`.replaceAll('/', String.raw`\/`);
      expect(raw).toContain(String.raw`\/Users\/test`);
      writeAt(dir, fileName, raw);
    }

    test('carries the app own report and names the cause', async () => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'OpenKnowledge-2026-08-27-045958.ips', {
        name: 'OpenKnowledge',
      });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      const entry = 'diagnostic-reports/OpenKnowledge-2026-08-27-045958.ips';
      expect(listZipEntries(zipPath)).toContain(entry);
      expect(readZipEntry(zipPath, entry)).toContain('USER 0');
      expect(readZipEntry(zipPath, 'state/diagnostic-reports-status.txt')).toBe(
        '1 collected (7d; 0 other-process report(s) ignored; 0 unparseable)\n',
      );
    });

    const URL_CREDENTIAL = 'https://svc:s3cretpassword@api.example.com/v1';

    test.each([
      ['with a project in scope', true],
      ['with no project in scope', false],
    ])('scrubs secrets out of a collected report, %s', async (_label, withBrain) => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'OpenKnowledge-2026-08-27-045958.ips', {
        name: 'OpenKnowledge',
        asi: `fetch failed for ${URL_CREDENTIAL}`,
      });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        ...(withBrain ? { projectDir: makeFullBrainDir() } : {}),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      const report = readZipEntry(
        zipPath,
        'diagnostic-reports/OpenKnowledge-2026-08-27-045958.ips',
      );
      expect(report).toContain('USER 0');
      expect(report).not.toContain('s3cretpassword');
      expect(report).not.toContain('/Users/test');
      expect(report).not.toContain(DEVICE_KEY);
      expect(report).not.toContain(BOOT_SESSION);
      expect(report).toContain(INCIDENT_ID);
      expect(report).toContain(SLEEP_WAKE);
    });

    test('scrubs secrets out of a truncated report that will not parse', async () => {
      const diagnosticReportsDir = makeTmpDir();
      const header = JSON.stringify({ name: 'OpenKnowledge', bug_type: '309' });
      const torn = `{"procName":"OpenKnowledge","asi":"fetch failed for ${URL_CREDENTIAL}`;
      writeAt(
        diagnosticReportsDir,
        'OpenKnowledge-torn.ips',
        `${header}\n${torn}`.replaceAll('/', String.raw`\/`),
      );
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      const report = readZipEntry(zipPath, 'diagnostic-reports/OpenKnowledge-torn.ips');
      expect(report).not.toContain('s3cretpassword');
    });

    test('says a report was rewritten even when redaction is disabled', async () => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'OpenKnowledge-2026-08-27-045958.ips', {
        name: 'OpenKnowledge',
      });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        redact: false,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      const readme = readZipEntry(zipPath, 'README.md');
      expect(readme).toContain('Redaction was disabled for this bundle');
      expect(readme).toContain('rewritten on the way in');
      expect(readme).toContain('not byte-identical to the files macOS wrote');
      const report = readZipEntry(
        zipPath,
        'diagnostic-reports/OpenKnowledge-2026-08-27-045958.ips',
      );
      expect(report).not.toContain(DEVICE_KEY);
      expect(report).not.toContain(String.raw`\/Users`);
    });

    test('claims no exception when no report was staged', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        redact: false,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir: makeTmpDir(),
      });

      const readme = readZipEntry(zipPath, 'README.md');
      expect(readme).toContain('Redaction was disabled for this bundle');
      expect(readme).not.toContain('exception');
    });

    test('does not carry another application report', async () => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'Slack-2026-08-27-045958.ips', { name: 'Slack' });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      expect(listZipEntries(zipPath).filter((e) => e.startsWith('diagnostic-reports/'))).toEqual(
        [],
      );
    });

    test('carries the reports and the record when full level has no brain in scope', async () => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'OpenKnowledge-2026-08-27-045958.ips', {
        name: 'OpenKnowledge',
      });
      writeDiagnosticReport(diagnosticReportsDir, 'Slack-2026-08-27-045958.ips', { name: 'Slack' });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath, summary } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      expect(summary.systemWide).toBe(true);
      const entries = listZipEntries(zipPath);
      expect(entries).toContain('diagnostic-reports/OpenKnowledge-2026-08-27-045958.ips');
      expect(entries).not.toContain('diagnostic-reports/Slack-2026-08-27-045958.ips');
      expect(readZipEntry(zipPath, 'state/diagnostic-reports-status.txt')).toBe(
        '1 collected (7d; 1 other-process report(s) ignored; 0 unparseable)\n',
      );
      expect(readZipEntry(zipPath, 'README.md')).toContain('Crash reports: written by macOS');
    });

    test('does not collect at standard level', async () => {
      const diagnosticReportsDir = makeTmpDir();
      writeDiagnosticReport(diagnosticReportsDir, 'OpenKnowledge-2026-08-27-045958.ips', {
        name: 'OpenKnowledge',
      });
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        level: 'standard',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir,
      });

      const entries = listZipEntries(zipPath);
      expect(entries.filter((e) => e.startsWith('diagnostic-reports/'))).toEqual([]);
      expect(readZipEntry(zipPath, 'state/diagnostic-reports-status.txt')).toBe(
        'not-collected (no collection attempted)\n',
      );
    });

    test('carries the OS termination evidence at full level', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir: makeTmpDir(),
        osTerminationEvidenceDeps: {
          platform: 'linux',
          runCommand: async () => ({
            status: 0,
            stdout:
              '2026-10-04T18:49:10.000000+0000 host kernel: Out of memory: Killed process 12 (openknowledge)\n',
            stderr: '',
          }),
        },
      });

      expect(JSON.parse(readZipEntry(zipPath, 'state/os-termination-evidence.json'))).toMatchObject(
        {
          source: 'linux-journal',
          outcome: 'collected',
          events: [{ origin: 'kernel', action: 'oom-kill', pid: 12, processName: 'openknowledge' }],
        },
      );
    });

    test('discloses collected OS termination records in a system-wide bundle README', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir: makeTmpDir(),
        osTerminationEvidenceDeps: {
          platform: 'linux',
          runCommand: async () => ({
            status: 0,
            stdout:
              '2026-10-04T18:49:10.000000+00:00 host kernel: Out of memory: Killed process 12 (openknowledge)\n',
            stderr: '',
          }),
        },
      });

      expect(listZipEntries(zipPath)).toContain('state/os-termination-evidence.json');
      expect(readZipEntry(zipPath, 'README.md')).toContain(
        'Termination records: read from the operating system',
      );
    });

    test('discloses kept records in the README even when one Windows log failed', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir: makeTmpDir(),
        osTerminationEvidenceDeps: {
          platform: 'win32',
          systemRoot: 'C:\\Windows',
          runCommand: async (_command, args) =>
            args[1] === 'System'
              ? {
                  status: 0,
                  stdout:
                    "<Event><System><Provider Name='EventLog'/><EventID>6008</EventID><TimeCreated SystemTime='2026-10-04T11:00:00Z'/></System></Event>",
                  stderr: '',
                }
              : { status: 5, stdout: '', stderr: 'Access is denied.' },
        },
      });

      expect(JSON.parse(readZipEntry(zipPath, 'state/os-termination-evidence.json'))).toMatchObject(
        { outcome: 'partial', events: [{ log: 'System', eventId: 6008 }] },
      );
      expect(readZipEntry(zipPath, 'README.md')).toContain(
        'Termination records: read from the operating system',
      );
    });

    test('marks the OS termination evidence as not collected at standard level', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        level: 'standard',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
      });

      expect(JSON.parse(readZipEntry(zipPath, 'state/os-termination-evidence.json'))).toEqual({
        schemaVersion: 1,
        outcome: 'not-collected',
      });
    });

    test('records an empty window rather than staying silent', async () => {
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level: 'full',
        projectDir: makeFullBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        diagnosticReportsDir: makeTmpDir(),
      });

      expect(readZipEntry(zipPath, 'state/diagnostic-reports-status.txt')).toBe(
        'none found in window (7d; 0 other-process report(s) ignored; 0 unparseable)\n',
      );
    });
  });

  test('scrubs ROTATED user logs too, whose counter suffix defeats an extension test', async () => {
    const brainDir = makeFullBrainDir();
    const userLogsDir = makeTmpDir();
    writeAt(
      userLogsDir,
      'desktop.2026-07-28.log.1',
      `${JSON.stringify({ msg: `token ${SECRET}` })}\n`,
    );
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir,
    });

    expect(listZipEntries(zipPath)).toContain('logs/desktop.2026-07-28.log.1');
    expect(readZipEntry(zipPath, 'logs/desktop.2026-07-28.log.1')).not.toContain(SECRET);
  });

  test('scrubs credentials in user logs, which are pino JSONL behind a .log suffix', async () => {
    const brainDir = makeFullBrainDir();
    const userLogsDir = makeTmpDir();
    writeAt(
      userLogsDir,
      'desktop.2026-07-28.log',
      `${JSON.stringify({
        attributes: [{ key: 'doc.name', value: { stringValue: 'secret-notes/plan' } }],
        msg: 'token ghp_0123456789abcdefghijABCDEFGHIJ123456 leaked into a log line',
      })}\n`,
    );
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entry = readZipEntry(zipPath, 'logs/desktop.2026-07-28.log');
    expect(entry).not.toContain('ghp_0123456789abcdefghijABCDEFGHIJ123456');
    expect(entry).toContain('[REDACTED-');
    expect(entry).toContain('secret-notes/plan');
  });

  test('omits telemetry entirely when the sink has never written', async () => {
    const brainDir = makeTmpDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
    });

    const entries = listZipEntries(zipPath);
    expect(entries.some((e) => e.startsWith('telemetry/'))).toBe(false);
    expect(entries).toContain('manifest.json');
  });

  test('scrubs seeded credentials while doc names ship raw, with no inverse-map sidecar', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
    });

    const spans = readZipEntry(zipPath, 'telemetry/spans-current.jsonl');
    expect(spans).not.toContain(SECRET);
    expect(spans).toContain('[REDACTED-GH-PAT]');
    expect(spans).toContain('secret-notes/plan');
    expect(spans).not.toMatch(/doc:[a-f0-9]{8}/);
    const manifest = JSON.parse(readZipEntry(zipPath, 'manifest.json'));
    expect(manifest.redaction.applied).toBe(true);
    const scrub = manifest.redaction.secretScrub;
    expect(scrub.redactions.map((r: { file: string }) => r.file)).toContain(
      'telemetry/spans-current.jsonl',
    );
    expect(summary.redactions).toEqual(scrub.redactions);
    expect(summary.redactedLineCount).toBe(scrub.redactedLineCount);
    expect(summary.redactedLineCount).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(dirname(outputPath), 'report.docnames.json'))).toBe(false);
    expect(listZipEntries(zipPath)).not.toContain('report.docnames.json');
  });

  test('canary: planted credentials appear in no full-tier bundle artifact', async () => {
    const brainDir = makeFullBrainDir();
    writeAt(
      brainDir,
      '.openknowledge/local/logs/server-current.jsonl',
      `{"level":50,"msg":"auth failed for ${SECRET}"}\n`,
    );
    writeAt(
      dirname(lossCaptureCurrentPath(brainDir)),
      'loss-current.jsonl',
      `${JSON.stringify({
        ts: 1,
        schemaVersion: 1,
        seq: 1,
        event: 'detector-trip',
        docName: 'notes/plan',
        writerId: `agent ${SECRET}`,
      })}\n`,
    );
    const outputPath = join(makeTmpDir(), 'report.zip');
    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
    });

    const textEntries = listZipEntries(zipPath).filter((e) => /\.(jsonl?|txt|log|lock)$/.test(e));
    for (const entry of textEntries) {
      expect(readZipEntry(zipPath, entry)).not.toContain(SECRET);
    }
    const ring = readZipEntry(zipPath, 'state/loss-current.jsonl');
    expect(ring).toContain('notes/plan');
    expect(ring).not.toContain(SECRET);
  });

  test('tier gating: the loss ring rides the full tier only, never the standard tier', async () => {
    const brainDir = makeFullBrainDir();
    writeAt(
      dirname(lossCaptureCurrentPath(brainDir)),
      'loss-current.jsonl',
      `${JSON.stringify({ ts: 1, schemaVersion: 1, seq: 1, event: 'checkpoint-write', docName: 'd' })}\n`,
    );

    const full = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'full.zip'),
    });
    expect(listZipEntries(full.zipPath)).toContain('state/loss-current.jsonl');

    const standard = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'standard.zip'),
    });
    expect(listZipEntries(standard.zipPath)).not.toContain('state/loss-current.jsonl');
  });

  test('redact: false leaves content unmodified with an empty audit', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: false,
      outputPath,
    });

    const spans = readZipEntry(zipPath, 'telemetry/spans-current.jsonl');
    expect(spans).toContain(SECRET);
    expect(spans).toContain('secret-notes/plan');
    const manifest = JSON.parse(readZipEntry(zipPath, 'manifest.json'));
    expect(manifest.redaction.applied).toBe(false);
    expect(manifest.redaction.secretScrub).toBeUndefined();
    expect(summary.redactions).toEqual([]);
    expect(summary.redactedLineCount).toBe(0);
  });

  test('persists the note and extra files, creating output parents as needed', async () => {
    const brainDir = makeFullBrainDir();
    const sourceDir = makeTmpDir();
    const minidump = Buffer.concat([
      Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0x00, 0xff]),
      Buffer.from(SECRET),
    ]);
    writeAt(sourceDir, 'crash.dmp', minidump);
    const outputPath = join(makeTmpDir(), 'nested', 'sub', 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      note: 'Editor froze after paste',
      redact: true,
      outputPath,
      extraFiles: [{ sourcePath: join(sourceDir, 'crash.dmp') }],
    });

    expect(readZipEntry(zipPath, 'note.txt')).toBe('Editor froze after paste');
    const bundled = readZipEntryBuffer(zipPath, 'extra/crash.dmp');
    expect(bundled.equals(minidump)).toBe(true);
    const manifest = JSON.parse(readZipEntry(zipPath, 'manifest.json'));
    const paths = manifest.files.map((f: { path: string }) => f.path);
    expect(paths).toContain('note.txt');
    expect(paths).toContain('extra/crash.dmp');
    expect(summary.files).toContain('note.txt');
    expect(summary.files).toContain('extra/crash.dmp');
  });

  test('scrubs a secret pasted into the note', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      note: `it broke after ${SECRET}`,
      redact: true,
      outputPath,
    });

    const note = readZipEntry(zipPath, 'note.txt');
    expect(note).not.toContain(SECRET);
    expect(note).toContain('[REDACTED-GH-PAT]');
    expect(summary.redactions.some((r) => r.file === 'note.txt')).toBe(true);
  });

  test('falls back to the system-wide standard set when no brain is in scope', async () => {
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'cli.log', 'started\n');
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      redact: true,
      outputPath,
      userLogsDir,
    });

    const entries = listZipEntries(zipPath);
    expect(entries).toContain('MANIFEST.json');
    expect(entries).toContain('sysinfo.json');
    expect(entries).toContain('logs/cli.log');
    expect(entries).not.toContain('manifest.json');
    expect(summary.level).toBe('full');
    expect(summary.systemWide).toBe(true);
    expect(summary.projectSlug).toBeNull();
  });
});

describe('collectReportBundle — desktop metadata seam', () => {
  const DESKTOP = { electronVersion: '1.2.3', packaged: true, channel: 'latest' };

  test('injected desktop metadata lands in the standard sysinfo and manifest', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      readDesktopEnv: () => DESKTOP,
    });

    expect(JSON.parse(readZipEntry(zipPath, 'sysinfo.json')).desktop).toEqual(DESKTOP);
    expect(JSON.parse(readZipEntry(zipPath, 'MANIFEST.json')).sysinfo.desktop).toEqual(DESKTOP);
  });

  test('injected desktop metadata lands in the full runtime block', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: false,
      outputPath,
      readDesktopEnv: () => DESKTOP,
    });

    expect(JSON.parse(readZipEntry(zipPath, 'state/runtime.json')).host.desktop).toEqual(DESKTOP);
  });

  test('a null seam records desktop: null at the standard level (not an Electron host)', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      readDesktopEnv: () => null,
    });

    expect(JSON.parse(readZipEntry(zipPath, 'sysinfo.json')).desktop).toBeNull();
  });
});

describe('collectReportBundle — host state files', () => {
  const FOLLOW = `${JSON.stringify({ schemaVersion: 1, following: true }, null, 2)}\n`;

  test.each([
    ['standard', true],
    ['full', true],
    ['standard', false],
  ] as const)(
    'a %s bundle (brain in scope: %s) carries each one under state/',
    async (level, inBrain) => {
      const brainDir = level === 'full' ? makeFullBrainDir() : makeStandardBrainDir();
      const outputPath = join(makeTmpDir(), 'report.zip');

      const { zipPath, summary } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        ...(inBrain ? { projectDir: brainDir } : {}),
        redact: true,
        outputPath,
        stateFiles: [{ name: 'preferences-follow.json', content: FOLLOW }],
      });

      expect(listZipEntries(zipPath)).toContain('state/preferences-follow.json');
      expect(readZipEntry(zipPath, 'state/preferences-follow.json')).toBe(FOLLOW);
      expect(summary.files).toContain('state/preferences-follow.json');
    },
  );

  test.each([
    ['standard', true],
    ['full', true],
    ['standard', false],
  ] as const)(
    'a %s bundle (brain in scope: %s) skips a name that is not a plain file name or that the bundle already uses',
    async (level, inBrain) => {
      const brainDir = level === 'full' ? makeFullBrainDir() : makeStandardBrainDir();
      const outputPath = join(makeTmpDir(), 'report.zip');
      const warnings: Record<string, unknown>[] = [];

      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        ...(inBrain ? { projectDir: brainDir } : {}),
        redact: true,
        outputPath,
        logger: { info: () => {}, warn: (payload) => warnings.push(payload) },
        stateFiles: [
          { name: '../escaped.json', content: 'escaped\n' },
          { name: 'nested/inner.json', content: 'nested\n' },
          { name: 'diagnostic-reports-status.txt', content: 'impostor\n' },
          { name: 'preferences-follow.json', content: FOLLOW },
          { name: 'preferences-follow.json', content: 'second\n' },
        ],
      });

      const entries = listZipEntries(zipPath);
      expect(entries.filter((entry) => entry.includes('escaped'))).toEqual([]);
      expect(entries.filter((entry) => entry.includes('inner.json'))).toEqual([]);
      expect(readZipEntry(zipPath, 'state/diagnostic-reports-status.txt')).not.toContain(
        'impostor',
      );
      expect(entries.filter((entry) => entry === 'state/preferences-follow.json')).toHaveLength(1);
      expect(readZipEntry(zipPath, 'state/preferences-follow.json')).toBe(FOLLOW);
      expect(warnings.filter((payload) => 'reason' in payload)).toEqual([
        { reason: 'not-a-file-name' },
        { reason: 'not-a-file-name' },
        { reason: 'name-taken' },
        { reason: 'name-taken' },
      ]);
    },
  );

  test('a credential that reaches a state file is scrubbed like the rest of the bundle', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      stateFiles: [{ name: 'preferences-follow.json', content: `{"leak":"${SECRET}"}\n` }],
    });

    expect(readZipEntry(zipPath, 'state/preferences-follow.json')).not.toContain(SECRET);
  });
});

describe('collectReportBundle — interface-language seam', () => {
  const LANGUAGE = {
    preference: 'system',
    locale: 'es',
    source: 'system',
    systemLanguages: ['es-ES', 'en-US'],
  } as const satisfies LanguageMetadata;

  test('injected language lands in the standard sysinfo and manifest', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      readLanguage: () => LANGUAGE,
    });

    expect(JSON.parse(readZipEntry(zipPath, 'sysinfo.json')).language).toEqual(LANGUAGE);
    expect(JSON.parse(readZipEntry(zipPath, 'MANIFEST.json')).sysinfo.language).toEqual(LANGUAGE);
  });

  test('injected language lands in the full runtime block and manifest host', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: false,
      outputPath,
      readLanguage: () => LANGUAGE,
    });

    expect(JSON.parse(readZipEntry(zipPath, 'state/runtime.json')).host.language).toEqual(LANGUAGE);
    expect(JSON.parse(readZipEntry(zipPath, 'manifest.json')).host.language).toEqual(LANGUAGE);
  });

  test('an explicit choice is recorded unresolved beside what it resolved to', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      readLanguage: () => ({
        preference: 'ar',
        locale: 'ar',
        source: 'explicit',
        systemLanguages: ['en-US'],
      }),
    });

    const { language } = JSON.parse(readZipEntry(zipPath, 'sysinfo.json'));
    expect(language.preference).toBe('ar');
    expect(language.source).toBe('explicit');
  });

  test('the default seam still records a language block at both levels', async () => {
    const standardOut = join(makeTmpDir(), 'standard.zip');
    const fullOut = join(makeTmpDir(), 'full.zip');

    const standard = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: standardOut,
    });
    const full = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      redact: false,
      outputPath: fullOut,
    });

    const standardLanguage = JSON.parse(readZipEntry(standard.zipPath, 'sysinfo.json')).language;
    expect(typeof standardLanguage.locale).toBe('string');
    expect(typeof standardLanguage.preference).toBe('string');
    expect(JSON.parse(readZipEntry(full.zipPath, 'manifest.json')).host).toHaveProperty('language');
  });
});

describe('collectReportBundle — extras scrubbed before bundling', () => {
  const scrubbed = { lineCount: 2, patterns: ['github-pat'] };
  const audit = { file: 'extra/agent-chat/chat.ndjson', ...scrubbed };

  function scrubbedExtra() {
    const sourceDir = makeTmpDir();
    writeAt(sourceDir, 'chat.ndjson', '{"line":"[REDACTED-GH-PAT]"}\n');
    return {
      sourcePath: join(sourceDir, 'chat.ndjson'),
      zipName: 'agent-chat/chat.ndjson',
      scrubbed,
    };
  }

  test("a standard bundle's README and MANIFEST count what the caller scrubbed", async () => {
    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'report.zip'),
      extraFiles: [scrubbedExtra()],
    });

    expect(summary.redactions).toContainEqual(audit);
    expect(JSON.parse(readZipEntry(zipPath, 'MANIFEST.json')).redactions).toContainEqual(audit);
    expect(readZipEntry(zipPath, 'README.md')).toContain(
      `${summary.redactedLineCount} line(s) were scrubbed across ${summary.redactions.length} file(s).`,
    );
    expect(summary.redactedLineCount).toBeGreaterThanOrEqual(2);
  });

  test("a full bundle's manifest counts what the caller scrubbed", async () => {
    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'report.zip'),
      extraFiles: [scrubbedExtra()],
    });

    expect(summary.redactions).toContainEqual(audit);
    const secretScrub = JSON.parse(readZipEntry(zipPath, 'manifest.json')).redaction.secretScrub;
    expect(secretScrub.redactions).toContainEqual(audit);
    expect(secretScrub.redactedLineCount).toBe(summary.redactedLineCount);
  });

  test('an extra with nothing scrubbed adds no audit entry', async () => {
    const extra = { ...scrubbedExtra(), scrubbed: { lineCount: 0, patterns: [] } };
    const { summary } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'report.zip'),
      extraFiles: [extra],
    });

    expect(summary.redactions.map((r) => r.file)).not.toContain('extra/agent-chat/chat.ndjson');
  });

  test('a full bundle adds no audit entry for an extra with nothing scrubbed', async () => {
    const extra = { ...scrubbedExtra(), scrubbed: { lineCount: 0, patterns: [] } };
    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'report.zip'),
      extraFiles: [extra],
    });

    const secretScrub = JSON.parse(readZipEntry(zipPath, 'manifest.json')).redaction.secretScrub;
    expect(summary.redactions.map((r) => r.file)).not.toContain(audit.file);
    expect(secretScrub.redactions.map((r: { file: string }) => r.file)).not.toContain(audit.file);
  });

  test.each(['standard', 'full'] as const)(
    'a %s bundle counts what the caller scrubbed with its own redaction off',
    async (level) => {
      const { summary } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        projectDir: level === 'full' ? makeFullBrainDir() : makeStandardBrainDir(),
        redact: false,
        outputPath: join(makeTmpDir(), 'report.zip'),
        extraFiles: [scrubbedExtra()],
      });

      expect(summary.redactions).toEqual([audit]);
      expect(summary.redactedLineCount).toBe(audit.lineCount);
    },
  );
});

describe('collectReportBundle — opted-in extras that cannot be staged', () => {
  function makeRecordingLogger() {
    const warnings: Array<{ payload: Record<string, unknown>; message: string }> = [];
    return {
      logger: {
        info: () => {},
        warn: (payload: Record<string, unknown>, message: string) => {
          warnings.push({ payload, message });
        },
      },
      warnings,
    };
  }

  test('standard level warns when an extra is unreadable and still builds the bundle', async () => {
    const brainDir = makeStandardBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');
    const missingDump = join(makeTmpDir(), 'vanished.dmp');
    const { logger, warnings } = makeRecordingLogger();

    const { zipPath, summary } = await collectReportBundle({
      level: 'standard',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      extraFiles: [{ sourcePath: missingDump }],
      logger,
    });

    expect(existsSync(zipPath)).toBe(true);
    expect(summary.files.some((f) => f.startsWith('extra/'))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.payload.sourcePath).toBe(missingDump);
  });

  test('full level warns when an extra is missing on disk and still builds the bundle', async () => {
    const brainDir = makeFullBrainDir();
    const outputPath = join(makeTmpDir(), 'report.zip');
    const missingDump = join(makeTmpDir(), 'vanished.dmp');
    const { logger, warnings } = makeRecordingLogger();

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      extraFiles: [{ sourcePath: missingDump }],
      logger,
    });

    expect(existsSync(zipPath)).toBe(true);
    expect(summary.files.some((f) => f.startsWith('extra/'))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.payload.sourcePath).toBe(missingDump);
  });
});

describe('collectReportBundle — package surface', () => {
  test('is exported from the package index', () => {
    expect(collectReportBundleFromIndex).toBe(collectReportBundle);
  });
});

describe('collectReportBundle — bug-report send ledger', () => {
  const LEDGER_YAML = [
    'version: 1',
    'id: 2026-08-19T16-42-03-547Z-bugreport.zip',
    'createdAt: 2026-08-19T16:42:03.547Z',
    'bundleLevel: full',
    'state: upload-failed',
    'lastError:',
    '  reason: upload-network-error',
    '  at: 2026-08-19T16:42:19.000Z',
    'attempts:',
    '  - at: 2026-08-19T16:42:03.547Z',
    '    transport: upload',
    '    outcome: failed',
    '    error: upload-network-error',
    '',
  ].join('\n');

  function makeBugReportsDir(): string {
    const dir = makeTmpDir('ok-bug-reports-');
    writeAt(dir, '2026-08-19T16-42-03-547Z-bugreport.yaml', LEDGER_YAML);
    writeAt(dir, '2026-08-19T16-42-03-547Z-bugreport.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    return dir;
  }

  test('full level stages the ledger so a failed send is answerable from the bundle', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      bugReportsDir: makeBugReportsDir(),
    });

    const entry = 'state/bug-reports/2026-08-19T16-42-03-547Z-bugreport.yaml';
    expect(listZipEntries(zipPath)).toContain(entry);
    expect(summary.files).toContain(entry);
    expect(readZipEntry(zipPath, entry)).toContain('upload-network-error');
  });

  test('standard level stages it too', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      bugReportsDir: makeBugReportsDir(),
    });

    expect(listZipEntries(zipPath)).toContain(
      'state/bug-reports/2026-08-19T16-42-03-547Z-bugreport.yaml',
    );
  });

  test('neither level stages the zip payloads sitting beside the sidecars', async () => {
    for (const level of ['standard', 'full'] as const) {
      const outputPath = join(makeTmpDir(), `${level}.zip`);
      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        projectDir: level === 'full' ? makeFullBrainDir() : makeStandardBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        bugReportsDir: makeBugReportsDir(),
      });

      expect(listZipEntries(zipPath).filter((e) => e.endsWith('-bugreport.zip'))).toEqual([]);
    }
  });

  test('the ledger goes through the secret scrub like every other staged text file', async () => {
    const dir = makeTmpDir('ok-bug-reports-');
    writeAt(
      dir,
      '2026-08-19T16-42-03-547Z-bugreport.yaml',
      `${LEDGER_YAML}note: it died right after I pasted ${SECRET}\n`,
    );

    for (const level of ['standard', 'full'] as const) {
      const outputPath = join(makeTmpDir(), `${level}.zip`);
      const { zipPath } = await collectReportBundle({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        level,
        projectDir: level === 'full' ? makeFullBrainDir() : makeStandardBrainDir(),
        redact: true,
        outputPath,
        userLogsDir: makeTmpDir(),
        bugReportsDir: dir,
      });

      const body = readZipEntry(
        zipPath,
        'state/bug-reports/2026-08-19T16-42-03-547Z-bugreport.yaml',
      );
      expect(body).toContain('upload-network-error');
      expect(body).not.toContain(SECRET);
    }
  });

  test('a dir with dozens of reports contributes a bounded, newest-first slice', async () => {
    const dir = makeTmpDir('ok-bug-reports-');
    for (let i = 0; i < 40; i += 1) {
      const stamp = `2026-08-${String((i % 28) + 1).padStart(2, '0')}T10-00-${String(i).padStart(2, '0')}-000Z`;
      writeAt(dir, `${stamp}-bugreport.yaml`, `id: ${stamp}-bugreport.zip\nstate: sent\n`);
    }
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      bugReportsDir: dir,
    });

    const staged = listZipEntries(zipPath).filter((e) => e.startsWith('state/bug-reports/'));
    expect(staged.length).toBe(25);
    expect(staged).toContain('state/bug-reports/2026-08-28T10-00-27-000Z-bugreport.yaml');
    expect(staged).not.toContain('state/bug-reports/2026-08-01T10-00-00-000Z-bugreport.yaml');
  });

  test('an absent reports dir is not an error', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      userLogsDir: makeTmpDir(),
      bugReportsDir: join(makeTmpDir(), 'does-not-exist'),
    });

    expect(existsSync(zipPath)).toBe(true);
    expect(listZipEntries(zipPath).filter((e) => e.startsWith('state/bug-reports/'))).toEqual([]);
  });
});

describe('collectReportBundle — README privacy disclosure', () => {
  const LEDGER_ENTRY = 'state/bug-reports/2026-08-19T16-42-03-547Z-bugreport.yaml';

  function makeMachineWideSources(): {
    userLogsDir: string;
    cachesDir: string;
    bugReportsDir: string;
  } {
    const userLogsDir = makeTmpDir();
    writeAt(userLogsDir, 'desktop.log', '{"level":30,"msg":"boot"}\n');
    const cachesDir = makeTmpDir();
    writeAt(
      cachesDir,
      'com.inkeep.open-knowledge.ShipIt/ShipIt_stderr.log',
      'ShipIt: installed update\n',
    );
    const bugReportsDir = makeTmpDir('ok-bug-reports-');
    writeAt(bugReportsDir, '2026-08-19T16-42-03-547Z-bugreport.yaml', 'version: 1\nstate: sent\n');
    return { userLogsDir, cachesDir, bugReportsDir };
  }

  function readmeSections(zipPath: string): { contents: string; privacy: string } {
    const [contents = '', privacy = ''] =
      readZipEntry(zipPath, 'README.md').split('\n## Contents\n')[1]?.split('\n## Privacy\n') ?? [];
    return { contents, privacy };
  }

  function paragraph(section: string, label: string): string | undefined {
    return section.split(label)[1]?.split('\n\n')[0];
  }

  test('a full-level bundle ships a README naming every entry, the machine-wide ones in its Privacy section', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath, summary } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      ...makeMachineWideSources(),
    });

    expect(listZipEntries(zipPath)).toContain('README.md');
    const { contents, privacy } = readmeSections(zipPath);
    for (const file of summary.files) expect(contents).toContain(`- ${file}\n`);
    const userWide = paragraph(privacy, 'Scope:');
    expect(userWide).toContain('- logs/desktop.log');
    expect(userWide).not.toContain('- logs/server-current.jsonl');
    expect(paragraph(privacy, 'Installer logs:')).toContain('- logs/ShipIt_stderr.log');
    expect(paragraph(privacy, 'Send history:')).toContain(`- ${LEDGER_ENTRY}`);
    expect(privacy).toContain('See manifest.json for the full redaction audit report.');
  });

  test('a full-level README says what the level adds and that document names are not redacted', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: makeFullBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      ...makeMachineWideSources(),
    });

    const { privacy } = readmeSections(zipPath);
    const added = paragraph(privacy, 'Full level:');
    expect(added).toContain('telemetry');
    expect(added).toContain('server');
    expect(added).toContain('runtime');
    expect(added).toContain('- telemetry/spans-current.jsonl');
    expect(added).toContain('- state/runtime.json');
    expect(added).toContain('Document names are not redacted');
    expect(readZipEntry(zipPath, 'telemetry/spans-current.jsonl')).toContain('secret-notes/plan');
    expect(privacy).not.toContain('safe to attach to a GitHub issue');
  });

  test('a full-level bundle with no brain in scope still says document names are not redacted', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      redact: true,
      outputPath,
      ...makeMachineWideSources(),
    });

    const { privacy } = readmeSections(zipPath);
    expect(paragraph(privacy, 'Full level:')).toContain('Document names are not redacted');
    expect(paragraph(privacy, 'Send history:')).toContain(`- ${LEDGER_ENTRY}`);
    expect(privacy).not.toContain('safe to attach to a GitHub issue');
  });

  test('a standard-level README keeps its Privacy section and makes no full-level claims', async () => {
    const outputPath = join(makeTmpDir(), 'report.zip');

    const { zipPath } = await collectReportBundle({
      level: 'standard',
      projectDir: makeStandardBrainDir(),
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath,
      ...makeMachineWideSources(),
    });

    const { privacy } = readmeSections(zipPath);
    expect(paragraph(privacy, 'Installer logs:')).toContain('- logs/ShipIt_stderr.log');
    expect(paragraph(privacy, 'Send history:')).toContain(`- ${LEDGER_ENTRY}`);
    expect(privacy).not.toContain('Full level:');
    expect(privacy).not.toContain('Document names are not redacted');
    expect(privacy).toContain('See MANIFEST.json for the full redaction audit report.');
    expect(privacy).toContain('This bundle is safe to attach to a GitHub issue.');
  });
});

describe('collectReportBundle — loss events the writer just recorded', () => {
  test.each([
    ['the default product home', undefined, '.openknowledge'],
    ["the Cloud product's home", 'cloud', '.openknowledge-cloud'],
  ] as const)('a detailed report carries them under %s', async (_name, channel, productHomeDir) => {
    onTestFinished(() => vi.unstubAllEnvs());
    const home = makeTmpDir('ok-report-loss-home-');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const brainDir = makeTmpDir();
    expect(lossCaptureCurrentPath(brainDir).startsWith(join(home, productHomeDir, 'logs'))).toBe(
      true,
    );

    const recorded = {
      event: 'guard-defer',
      docName: 'notes/plan',
      writerId: null,
      site: 'site-2',
      lostLen: 12,
      digest: 'deadbeef',
    } as const;
    const ring = new LossCaptureRing({ projectDir: brainDir, now: () => 4242 });
    await ring.record(recorded);
    await ring.drain();

    const { zipPath } = await collectReportBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      level: 'full',
      projectDir: brainDir,
      brainKey: TEST_BRAIN_KEY,
      redact: true,
      outputPath: join(makeTmpDir(), 'report.zip'),
    });

    const lines = readZipEntry(zipPath, 'state/loss-current.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(lines).toEqual([expect.objectContaining({ ...recorded, ts: 4242, seq: 1 })]);
  });
});
