import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { okBrainLogsDir, okEarlierProjectLogsDir } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { collectBundle, SECRET_SCRUB_EXTENSIONS } from './bundle.ts';
import { CONTENT_SUBDIRS_MASKED } from './bundle-redact.ts';

const tmpDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  tmpDirs.length = 0;
});

describe('staged-content coverage', () => {
  const TOP_LEVEL = {
    telemetry: 'masked',
    logs: 'masked',
    process: 'masked',
    'diagnostic-reports': 'masked',
    state: 'masked-separately',
    earlier: 'masked-separately',
    legacy: 'masked-separately',
    extra: 'raw-bytes-by-design',
  } as const;

  test('every masked subdir is declared, and every declared one is masked', () => {
    const declared = Object.entries(TOP_LEVEL)
      .filter(([, mode]) => mode === 'masked')
      .map(([dir]) => dir)
      .sort();
    expect([...CONTENT_SUBDIRS_MASKED].sort()).toEqual(declared);
  });

  test('the only unmasked staged directory is the declared binary exemption', () => {
    const unmasked = Object.entries(TOP_LEVEL)
      .filter(([, mode]) => mode === 'raw-bytes-by-design')
      .map(([dir]) => dir);
    expect(unmasked).toEqual(['extra']);
  });

  test('the secret-scrub extension set is exactly what is declared', () => {
    expect([...SECRET_SCRUB_EXTENSIONS].sort()).toEqual([
      '.ips',
      '.json',
      '.jsonl',
      '.lock',
      '.log',
      '.txt',
      '.yaml',
      '.yml',
    ]);
  });

  test('every text file family the masked subdirs stage is scrub-registered', () => {
    const stagedExtensions = {
      telemetry: ['.jsonl'],
      logs: ['.jsonl', '.log'],
      process: ['.json', '.txt'],
      'diagnostic-reports': ['.ips'],
    } as const;
    expect(Object.keys(stagedExtensions).sort()).toEqual([...CONTENT_SUBDIRS_MASKED].sort());
    for (const [dir, exts] of Object.entries(stagedExtensions)) {
      for (const ext of exts) {
        expect(SECRET_SCRUB_EXTENSIONS.has(ext), `${dir} stages ${ext}`).toBe(true);
      }
    }
  });

  test('collectBundle produces no top-level directory this file does not declare', async () => {
    const contentDir = mkdtempSync(resolve(tmpdir(), 'ok-staging-coverage-'));
    tmpDirs.push(contentDir);
    writeFileSync(join(contentDir, 'note.md'), '# note\n');
    const home = mkdtempSync(resolve(tmpdir(), 'ok-staging-coverage-home-'));
    tmpDirs.push(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const currentDir = okBrainLogsDir(contentDir);
    mkdirSync(currentDir, { recursive: true });
    const earlierDir = okEarlierProjectLogsDir(contentDir);
    mkdirSync(earlierDir, { recursive: true });
    const diagnosticFamilies = [
      ['server-current.jsonl', join(contentDir, '.openknowledge', 'local', 'logs')],
      ['spans-current.jsonl', join(contentDir, '.openknowledge', 'local', 'telemetry')],
      ['last-spawn-error.log', join(contentDir, '.openknowledge', 'local')],
    ] as const;
    for (const [filename, legacyDir] of diagnosticFamilies) {
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(currentDir, filename), '{"source":"current"}\n');
      writeFileSync(join(earlierDir, filename), '{"source":"earlier"}\n');
      writeFileSync(join(legacyDir, filename), '{"source":"legacy"}\n');
    }

    const reportsDir = mkdtempSync(resolve(tmpdir(), 'ok-staging-coverage-reports-'));
    tmpDirs.push(reportsDir);
    const reportPath = join(reportsDir, 'OpenKnowledge-2026-05-28-142201.ips');
    writeFileSync(
      reportPath,
      `${JSON.stringify({ name: 'OpenKnowledge', timestamp: '2026-05-28 14:22:01.00 +0000' })}\n{"procName":"OpenKnowledge"}\n`,
    );

    const processDir = mkdtempSync(resolve(tmpdir(), 'ok-staging-coverage-process-'));
    tmpDirs.push(processDir);
    writeFileSync(join(processDir, 'sample.txt'), 'process sample\n');

    const extraDir = mkdtempSync(resolve(tmpdir(), 'ok-staging-coverage-extra-'));
    tmpDirs.push(extraDir);
    const extraPath = join(extraDir, 'minidump.dmp');
    writeFileSync(extraPath, Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0x00, 0x01]));

    const collected = await collectBundle({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir,
      processDir,
      extraFiles: [{ sourcePath: extraPath }],
      diagnosticReports: {
        files: [reportPath],
        outcome: 'collected',
        foreignIgnored: 0,
        unparseable: 0,
        droppedOverCap: 0,
        windowDays: 7,
      },
      deps: {
        fetchAgentPresence: async () => ({ kind: 'unreachable' }),
        fetchAgentEffects: async () => ({ kind: 'unreachable' }),
        fetchWatcherRecent: async () => ({ kind: 'unreachable' }),
        readShadowHead: () => null,
        readCheckpointRefs: () => null,
        now: () => new Date('2026-05-28T14:22:01.000Z'),
        okVersion: () => '0.7.99',
        readDesktopEnv: () => null,
        readRuntime: () => ({ nodeVersion: 'v24.18.0', platform: 'darwin', arch: 'arm64' }),
        isOtlpPushEnabled: () => false,
      },
    });

    try {
      const produced = readdirSync(collected.stagingDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
      expect(produced).toContain('diagnostic-reports');
      expect(produced).toContain('process');
      expect(produced).toContain('extra');
      expect(produced).toContain('earlier');
      expect(produced).toContain('legacy');
      for (const dir of produced) {
        expect(Object.keys(TOP_LEVEL), `staged directory "${dir}" is undeclared`).toContain(dir);
      }
    } finally {
      collected.cleanup();
    }
  });
});
