import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  okBrainLogsDir,
  thisComputersSettingsFile,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { getLocalDir, settingsFileStore } from '@inkeep/openknowledge-server';
import { unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  REFUSED_LOOPBACK_ORIGIN,
  REFUSED_LOOPBACK_ORIGIN_ALT,
} from '../../../../../test-support/refused-loopback.test-helper.ts';
import { createDeviceSettings } from '../../../../cli/src/background-host/endpoint/device-settings.ts';
import { createDesktopPersonalSettings } from '../desktop-personal-settings.ts';
import {
  SIGNED_OUT,
  startAnsweringEndpoint,
} from '../endpoint-client/endpoint-client.test-helper.ts';
import { createMainSettingsClient } from '../endpoint-client/main-endpoint-client.ts';

const startedSpanNames: string[] = [];
let reportFilesystem: { cachesDir: string; diagnosticReportsDir: string };

vi.mock('@inkeep/openknowledge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge')>();
  return {
    ...actual,
    collectReportBundle: (options: Parameters<typeof actual.collectReportBundle>[0]) =>
      actual.collectReportBundle({
        ...options,
        cachesDir: options.cachesDir ?? reportFilesystem.cachesDir,
        diagnosticReportsDir: options.diagnosticReportsDir ?? reportFilesystem.diagnosticReportsDir,
      }),
  };
});

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getTracer: () => ({
      startSpan(name: string) {
        startedSpanNames.push(name);
        return {
          isRecording: () => true,
          setAttribute: () => {},
          setAttributes: () => {},
          setStatus: () => {},
          end: () => {},
        };
      },
    }),
  };
});

import {
  createBugReportSidecarStore,
  readReportSidecar,
  sidecarPathForId,
} from '../bug-report-sidecar.ts';
import { createCrashDetection } from '../crash-detection.ts';
import { buildMinidump } from '../minidump.test-helper.ts';
import { handleShellOpenExternal } from '../shell-allowlist.ts';
import {
  type BugReportCreateDeps,
  type BugReportScreenshotEntry,
  type BugReportSendDeps,
  type CapturableImage,
  type CaptureScreenshotDeps,
  createBugReportMediaHold,
  DEFAULT_BUG_REPORT_INTAKE_URL,
  followReportRecording,
  handleBugReportCaptureScreenshot,
  handleBugReportCrashAck,
  handleBugReportCrashDumpAvailability,
  handleBugReportCreate,
  handleBugReportSend,
  MAX_UPLOAD_ZIP_BYTES,
  type MinidumpIntent,
  type OkBugReportCreateRequest,
  parseTransportSafeUrl,
  resolveBugReportIntakeUrl,
  resolveMinidumpAttachment,
  resolveMinidumpIntent,
  type StagedAttachment,
  type StagedRecording,
} from './bug-report.ts';

async function readSidecarValue(path: string) {
  const result = await readReportSidecar(path);
  return result.kind === 'ok' ? result.sidecar : null;
}

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'ok-bugreport-ipc-'): string {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  'HOME',
  'OK_DESKTOP_VERSION',
  'OK_DESKTOP_PACKAGED',
  'OK_DESKTOP_CHANNEL',
] as const;
let envSnapshot: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  reportFilesystem = {
    cachesDir: makeTmpDir('ok-bugreport-caches-'),
    diagnosticReportsDir: makeTmpDir('ok-bugreport-diagnostics-'),
  };
  envSnapshot = {};
  for (const key of ENV_KEYS) envSnapshot[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = envSnapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs.length = 0;
});

function writeAt(baseDir: string, relPath: string, body: string): void {
  const full = join(baseDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

function listZipEntries(zipPath: string): string[] {
  const entries: string[] = [];
  unzipSync(readFileSync(zipPath), {
    filter({ name }) {
      entries.push(name);
      return false;
    },
  });
  return entries;
}

function readZipEntry(zipPath: string, entry: string): string {
  return readZipEntryBytes(zipPath, entry).toString('utf8');
}

function readZipEntryBytes(zipPath: string, entry: string): Buffer {
  const entries = unzipSync(readFileSync(zipPath), { filter: ({ name }) => name === entry });
  if (!Object.hasOwn(entries, entry)) throw new Error(`Missing ZIP entry: ${entry}`);
  return Buffer.from(entries[entry]);
}

function makeBrainDir(): string {
  const brainDir = makeTmpDir();
  return brainDir;
}

const TEST_BRAIN_KEY = 'local/brn_00000000-0000-4000-8000-000000000001';

const DESKTOP_META = { version: '0.9.9-test.1', packaged: false, channel: 'beta' };

function makeDeps(overrides: Partial<BugReportCreateDeps> = {}): BugReportCreateDeps {
  return {
    readDiagnosticsRecord: () => DEFAULT_DIAGNOSTICS_RECORD,
    projectDir: null,
    desktopMeta: DESKTOP_META,
    outputPath: join(makeTmpDir(), 'report.zip'),
    userLogsDir: makeTmpDir(),
    cachesDir: makeTmpDir(),
    ...overrides,
  };
}

function dumpLookup(path: string | null, foreignSkipped = 0, unknownSkipped = 0) {
  return { path, foreignSkipped, unknownSkipped };
}

function makeLogRecorder() {
  const lines: Array<{
    level: 'info' | 'warn';
    payload: Record<string, unknown>;
    message: string;
  }> = [];
  const ofPhase = (phase: 'intent' | 'outcome') => {
    const found = lines.filter(
      (l) => l.payload.event === 'bug-report.minidump-decision' && l.payload.phase === phase,
    );
    if (found.length > 1) throw new Error(`expected at most one ${phase}, got ${found.length}`);
    return found[0];
  };
  return {
    lines,
    logger: {
      info: (payload: Record<string, unknown>, message: string) => {
        lines.push({ level: 'info', payload, message });
      },
      warn: (payload: Record<string, unknown>, message: string) => {
        lines.push({ level: 'warn', payload, message });
      },
    },
    intent: () => ofPhase('intent'),
    outcome: () => ofPhase('outcome'),
    decisions: () => lines.filter((l) => l.payload.event === 'bug-report.minidump-decision'),
  };
}

describe('handleBugReportCreate — agent chat transcript', () => {
  const threadId = '0f5c0c0b-f439-4e49-84d6-6a6a97d675c6';

  test("attaches the chosen chat's transcript with secrets scrubbed", async () => {
    process.env.HOME = makeTmpDir('ok-bugreport-home-');
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    const secret = `ghp_${'a'.repeat(36)}`;
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `{"kind":"user_message","content":"use ${secret}"}\n{"kind":"session_update"}\n`,
    );
    writeFileSync(join(threadsDir, `${threadId}.meta.json`), '{"version":1}');
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      agentChatThreadDirs: [makeTmpDir('ok-bugreport-empty-'), threadsDir],
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries.some((entry) => entry.startsWith('logs/ShipIt_'))).toBe(false);
    expect(entries).toContain(`extra/agent-chat/${threadId}.ndjson`);
    expect(entries).toContain(`extra/agent-chat/${threadId}.meta.json`);
    const transcript = readZipEntry(result.zipPath, `extra/agent-chat/${threadId}.ndjson`);
    expect(transcript).toContain('[REDACTED-GH-PAT]');
    expect(transcript).not.toContain(secret);
    const audit = {
      file: `extra/agent-chat/${threadId}.ndjson`,
      lineCount: 1,
      patterns: ['github-pat'],
    };
    expect(result.summary.redactions).toEqual([audit]);
    expect(result.summary.redactedLineCount).toBe(1);
    expect(JSON.parse(readZipEntry(result.zipPath, 'MANIFEST.json')).redactions).toEqual([audit]);
    expect(readZipEntry(result.zipPath, 'README.md')).toContain(
      '1 line(s) were scrubbed across 1 file(s).',
    );
  });

  test.each(['standard', 'full'] as const)(
    'a %s report collects and scrubs synthetic installer logs alongside the transcript',
    async (level) => {
      const threadsDir = makeTmpDir('ok-bugreport-threads-');
      const cachesDir = makeTmpDir('ok-bugreport-caches-');
      const secret = `ghp_${'d'.repeat(36)}`;
      writeAt(
        threadsDir,
        `${threadId}.ndjson`,
        `${JSON.stringify({ kind: 'user_message', content: `use ${secret}` })}\n`,
      );
      const installerLogs = ['ShipIt_stderr.log', 'ShipIt_stdout.log.1'];
      for (const name of installerLogs) {
        writeAt(
          cachesDir,
          `com.inkeep.open-knowledge.ShipIt/${name}`,
          `installer diagnostic ${name}\ntoken ${secret}\n`,
        );
      }
      writeAt(
        cachesDir,
        'com.example.unrelated.ShipIt/ShipIt_stdout.log',
        'unrelated installer diagnostic\n',
      );
      const deps = makeDeps({
        projectDir: makeBrainDir(),
        agentChatThreadDirs: [threadsDir],
        cachesDir,
      });

      const result = await handleBugReportCreate(deps, {
        kind: 'create',
        level,
        agentChatThreadId: threadId,
      });

      if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
      const entries = listZipEntries(result.zipPath);
      expect(entries.filter((entry) => entry.startsWith('logs/')).sort()).toEqual(
        installerLogs.map((name) => `logs/${name}`).sort(),
      );
      for (const name of installerLogs) {
        const body = readZipEntry(result.zipPath, `logs/${name}`);
        expect(body).toContain(`installer diagnostic ${name}`);
        expect(body).toContain('[REDACTED-GH-PAT]');
        expect(body).not.toContain(secret);
      }
      const transcriptPath = `extra/agent-chat/${threadId}.ndjson`;
      const transcript = readZipEntry(result.zipPath, transcriptPath);
      expect(transcript).toContain('[REDACTED-GH-PAT]');
      expect(transcript).not.toContain(secret);
      const audit = [...installerLogs.map((name) => `logs/${name}`), transcriptPath].map(
        (file) => ({ file, lineCount: 1, patterns: ['github-pat'] }),
      );
      expect(result.summary.redactions).toHaveLength(3);
      expect(result.summary.redactions).toEqual(expect.arrayContaining(audit));
      expect(result.summary.redactedLineCount).toBe(3);
      const manifest = JSON.parse(
        readZipEntry(result.zipPath, level === 'full' ? 'manifest.json' : 'MANIFEST.json'),
      );
      const manifestAudit = level === 'full' ? manifest.redaction.secretScrub : manifest;
      expect(manifestAudit.redactions).toHaveLength(3);
      expect(manifestAudit.redactions).toEqual(expect.arrayContaining(audit));
      if (level === 'standard') {
        expect(readZipEntry(result.zipPath, 'README.md')).toContain(
          '3 line(s) were scrubbed across 3 file(s).',
        );
      } else {
        expect(manifestAudit.redactedLineCount).toBe(3);
      }
    },
  );

  test('a token that starts a line of tool output never reaches the zip', async () => {
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    const secret = `gho_${'b'.repeat(36)}`;
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `${JSON.stringify({ kind: 'agent_stderr', line: `$ gh auth token\n${secret}\n`, ts: 1 })}\n`,
    );
    const deps = makeDeps({ projectDir: makeBrainDir(), agentChatThreadDirs: [threadsDir] });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const transcript = readZipEntry(result.zipPath, `extra/agent-chat/${threadId}.ndjson`);
    expect(transcript).not.toContain(secret);
    expect(transcript).toContain('[REDACTED-GH-PAT]');
  });

  test("a detailed report audits the transcript's redactions in its manifest", async () => {
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    const secret = `ghp_${'c'.repeat(36)}`;
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `${JSON.stringify({ kind: 'agent_stderr', line: `token ${secret}`, ts: 1 })}\n`,
    );
    const deps = makeDeps({ projectDir: makeBrainDir(), agentChatThreadDirs: [threadsDir] });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'full',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(readZipEntry(result.zipPath, `extra/agent-chat/${threadId}.ndjson`)).not.toContain(
      secret,
    );
    const audit = {
      file: `extra/agent-chat/${threadId}.ndjson`,
      lineCount: 1,
      patterns: ['github-pat'],
    };
    expect(result.summary.redactions).toContainEqual(audit);
    expect(
      JSON.parse(readZipEntry(result.zipPath, 'manifest.json')).redaction.secretScrub.redactions,
    ).toContainEqual(audit);
  });

  test('a newest event too large to read is logged as left out, with the reason', async () => {
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    writeFileSync(
      join(threadsDir, `${threadId}.ndjson`),
      `{"kind":"turn_started","ts":1}\n${JSON.stringify({ kind: 'agent_stderr', line: 'x'.repeat(600), ts: 2 })}\n`,
    );
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      agentChatThreadDirs: [threadsDir],
      agentChatTranscriptMaxBytes: 100,
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.includes('agent-chat/'))).toBe(false);
    const chatLines = recorder.lines.filter((l) => l.payload.event === 'bug-report.agent-chat');
    expect(chatLines).toEqual([
      expect.objectContaining({
        level: 'warn',
        payload: expect.objectContaining({ threadId, attached: false, reason: 'too-large' }),
      }),
    ]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a transcript lookup that fails for another reason is logged with its error',
    async () => {
      const locked = join(makeTmpDir('ok-bugreport-threads-'), 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, `${threadId}.ndjson`), '{"kind":"turn_started","ts":1}\n');
      chmodSync(locked, 0o000);
      const recorder = makeLogRecorder();
      const deps = makeDeps({
        projectDir: makeBrainDir(),
        agentChatThreadDirs: [locked],
        logger: recorder.logger,
      });

      try {
        const result = await handleBugReportCreate(deps, {
          kind: 'create',
          level: 'standard',
          agentChatThreadId: threadId,
        });
        if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
      } finally {
        chmodSync(locked, 0o755);
      }
      const chatLine = recorder.lines.find((l) => l.payload.event === 'bug-report.agent-chat');
      expect(chatLine?.payload).toMatchObject({
        threadId,
        attached: false,
        reason: 'stage-failed',
      });
      expect(chatLine?.payload.err).toMatchObject({ code: 'EACCES' });
    },
  );

  test('missing metadata is logged as left out, and the transcript still goes in', async () => {
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    writeFileSync(join(threadsDir, `${threadId}.ndjson`), '{"kind":"turn_started","ts":1}\n');
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      agentChatThreadDirs: [threadsDir],
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain(`extra/agent-chat/${threadId}.ndjson`);
    expect(entries).not.toContain(`extra/agent-chat/${threadId}.meta.json`);
    expect(recorder.lines).toContainEqual(
      expect.objectContaining({
        level: 'info',
        payload: expect.objectContaining({
          event: 'bug-report.agent-chat',
          threadId,
          attached: true,
        }),
      }),
    );
    expect(
      recorder.lines.filter((l) => l.payload.event === 'bug-report.agent-chat-metadata'),
    ).toEqual([
      expect.objectContaining({
        level: 'warn',
        payload: expect.objectContaining({ threadId, attached: false, reason: 'not-found' }),
      }),
    ]);
  });

  test('metadata too large to read is logged as left out, and the transcript still goes in', async () => {
    const threadsDir = makeTmpDir('ok-bugreport-threads-');
    writeFileSync(join(threadsDir, `${threadId}.ndjson`), '{"kind":"turn_started","ts":1}\n');
    writeFileSync(
      join(threadsDir, `${threadId}.meta.json`),
      JSON.stringify({ version: 1, info: { title: 'x'.repeat(300_000) } }),
    );
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      agentChatThreadDirs: [threadsDir],
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain(`extra/agent-chat/${threadId}.ndjson`);
    expect(entries).not.toContain(`extra/agent-chat/${threadId}.meta.json`);
    expect(
      recorder.lines.filter((l) => l.payload.event === 'bug-report.agent-chat-metadata'),
    ).toEqual([
      expect.objectContaining({
        level: 'warn',
        payload: expect.objectContaining({ threadId, attached: false, reason: 'too-large' }),
      }),
    ]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'metadata that cannot be read is logged with its error, and the transcript still goes in',
    async () => {
      const threadsDir = makeTmpDir('ok-bugreport-threads-');
      writeFileSync(join(threadsDir, `${threadId}.ndjson`), '{"kind":"turn_started","ts":1}\n');
      const metaPath = join(threadsDir, `${threadId}.meta.json`);
      writeFileSync(metaPath, '{"version":1}');
      chmodSync(metaPath, 0o000);
      const recorder = makeLogRecorder();
      const deps = makeDeps({
        projectDir: makeBrainDir(),
        agentChatThreadDirs: [threadsDir],
        logger: recorder.logger,
      });

      const result = await handleBugReportCreate(deps, {
        kind: 'create',
        level: 'standard',
        agentChatThreadId: threadId,
      });

      if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
      expect(listZipEntries(result.zipPath)).toContain(`extra/agent-chat/${threadId}.ndjson`);
      const metadataLine = recorder.lines.find(
        (l) => l.payload.event === 'bug-report.agent-chat-metadata',
      );
      expect(metadataLine?.payload).toMatchObject({
        threadId,
        attached: false,
        reason: 'stage-failed',
      });
      expect(metadataLine?.payload.err).toMatchObject({ code: 'EACCES' });
    },
  );

  test('a transcript that cannot be found leaves the rest of the report intact', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      agentChatThreadDirs: [makeTmpDir('ok-bugreport-empty-')],
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: threadId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.includes('agent-chat/'))).toBe(false);
    expect(recorder.lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        payload: expect.objectContaining({
          event: 'bug-report.agent-chat',
          threadId,
          attached: false,
        }),
      }),
    );
  });

  test('rejects a thread id that is not a chat id', async () => {
    const deps = makeDeps({ projectDir: makeBrainDir() });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      agentChatThreadId: '../../../etc/passwd',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid-request');
  });
});

describe('handleBugReportCreate — brain bundle', () => {
  test('builds the zip at the returned path with the brain content set and the note', async () => {
    const brainDir = makeBrainDir();
    const home = makeTmpDir();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    onTestFinished(() => vi.unstubAllEnvs());
    writeAt(getLocalDir(brainDir), 'server.lock', '{"pid":1234}\n');
    writeAt(brainDir, '.openknowledge/local/logs/server-current.jsonl', '{"level":30}\n');
    const deps = makeDeps({ projectDir: brainDir, brainKey: TEST_BRAIN_KEY });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      note: 'it crashed while saving',
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(result.zipPath).toBe(deps.outputPath as string);
    expect(existsSync(result.zipPath)).toBe(true);
    expect(result.zipSizeBytes).toBe(statSync(result.zipPath).size);
    expect(result.zipSizeBytes).toBeGreaterThan(0);
    expect(result.summary.level).toBe('standard');
    expect(result.summary.systemWide).toBe(false);
    expect(result.summary.projectSlug).toBe(TEST_BRAIN_KEY);

    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain('lockdir/server.lock');
    expect(entries).toContain('local-logs/server-current.jsonl');
    expect(entries).toContain('sysinfo.json');
    expect(entries).toContain('note.txt');
    expect(readZipEntry(result.zipPath, 'note.txt')).toContain('it crashed while saving');
  });

  test('carries the send ledger from the directory the report is written into', async () => {
    const reportsDir = makeTmpDir('ok-bugreport-reports-');
    writeFileSync(
      join(reportsDir, '2026-08-19T16-42-03-547Z-bugreport.yaml'),
      ['id: 2026-08-19T16-42-03-547Z-bugreport.zip', 'state: upload-failed'].join('\n'),
    );
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      outputPath: join(reportsDir, 'report.zip'),
    });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain('state/bug-reports/2026-08-19T16-42-03-547Z-bugreport.yaml');
    expect(entries.filter((e) => e.endsWith('.zip'))).toEqual([]);
  });

  test('rejects a create request whose note exceeds the length ceiling', async () => {
    const deps = makeDeps({ projectDir: makeBrainDir() });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      note: 'x'.repeat(32_769),
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('invalid-request');
  });

  test('redacts a seeded secret in the bundled copy and audits it in the summary', async () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwx';
    const brainDir = makeBrainDir();
    writeAt(
      brainDir,
      '.openknowledge/local/logs/server-current.jsonl',
      `{"msg":"key ${secret}"}\n`,
    );
    const deps = makeDeps({ projectDir: brainDir });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const bundled = readZipEntry(result.zipPath, 'local-logs/server-current.jsonl');
    expect(bundled).not.toContain(secret);
    expect(bundled).toContain('[REDACTED-ANTHROPIC]');
    expect(result.summary.redactions.length).toBeGreaterThan(0);
    expect(result.summary.redactedLineCount).toBeGreaterThan(0);
  });

  test('full level stamps the desktop host metadata into the bundle runtime block', async () => {
    const brainDir = makeBrainDir();
    const deps = makeDeps({ projectDir: brainDir });
    process.env.OK_DESKTOP_VERSION = 'env-canary-must-not-be-read';
    process.env.OK_DESKTOP_PACKAGED = '1';
    process.env.OK_DESKTOP_CHANNEL = 'env-canary';

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'full' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(result.summary.level).toBe('full');
    const runtime = JSON.parse(readZipEntry(result.zipPath, 'state/runtime.json'));
    expect(runtime.host.desktop).toEqual({
      electronVersion: DESKTOP_META.version,
      packaged: false,
      channel: 'beta',
    });
  });

  test('the full brain manifest holds the last device answer while an earlier log stays eligible for a report', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const home = makeTmpDir();
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    mkdirSync(paths.stateRoot, { recursive: true });
    const main = createDesktopPersonalSettings({
      paths,
      hasDeviceAuthority: true,
      translate: (s) => s,
      applyLanguage() {},
      applyTheme() {},
      applySpelling() {},
      refreshMenu() {},
    });
    const readDiagnosticsRecord = followReportRecording(main);
    main.start();
    expect(main.read('diagnostics.record').value).toBe(true);
    const service = createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store: settingsFileStore(thisComputersSettingsFile(paths)),
      changed() {},
    });
    await service.change({ set: { 'diagnostics.record': false } });
    const { endpoint } = await startAnsweringEndpoint(
      async () => SIGNED_OUT,
      {
        read: async () => ({ kind: 'settings', settings: { settings: {} } }),
        change: async () => {
          throw new Error('Unexpected account write');
        },
      },
      service,
    );
    let notifySettingsChanged: () => void = () => {};
    const stop = main.follow({
      endpoint: { current: () => endpoint.value, subscribe: () => () => {} },
      client: createMainSettingsClient(() => endpoint.value),
      changes: {
        onPersonalSettingsChanged: (notify) => {
          notifySettingsChanged = notify;
          return () => {};
        },
      },
    });
    const file = thisComputersSettingsFile(paths).path;
    try {
      await expect.poll(readDiagnosticsRecord).toBe(false);
      writeFileSync(file, 'diagnostics: [');
      notifySettingsChanged();
      await expect.poll(() => main.read('diagnostics.record').state).toBe('unreadable');
      expect(main.read('diagnostics.record').value).toBe(true);
    } finally {
      await stop();
    }
    writeFileSync(file, 'diagnostics:\n  record: true\n');
    const brainDir = makeBrainDir();
    writeAt(okBrainLogsDir(brainDir, home), 'server-current.jsonl', '{"msg":"recorded earlier"}\n');
    const deps = makeDeps({
      projectDir: brainDir,
      readDiagnosticsRecord,
    });
    const full = await handleBugReportCreate(deps, { kind: 'create', level: 'full' });
    if (!full.ok) throw new Error(full.error);
    expect(
      JSON.parse(readZipEntry(full.zipPath, 'manifest.json')).telemetry.localSink.enabled,
    ).toBe(false);
    expect(readZipEntry(full.zipPath, 'logs/server-current.jsonl')).toContain('recorded earlier');
    const standard = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });
    if (!standard.ok) throw new Error(standard.error);
    expect(readZipEntry(standard.zipPath, 'local-logs/server-current.jsonl')).toContain(
      'recorded earlier',
    );
  });

  test('the injected desktop language reaches the bundle, not the POSIX default', async () => {
    const brainDir = makeBrainDir();
    const desktopLanguage = {
      preference: 'zh-Hant',
      locale: 'zh-Hant',
      source: 'explicit',
      systemLanguages: ['zh-TW', 'en-US'],
    } as const;
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const deps = makeDeps({
      projectDir: brainDir,
      readLanguage: () => desktopLanguage,
      readDiagnosticsRecord: () => false,
    });
    const priorLang = process.env.LANG;
    process.env.LANG = 'fr_FR.UTF-8';

    try {
      const full = await handleBugReportCreate(deps, { kind: 'create', level: 'full' });
      if (!full.ok) throw new Error(`expected ok, got: ${full.error}`);
      expect(
        JSON.parse(readZipEntry(full.zipPath, 'manifest.json')).telemetry.localSink.enabled,
      ).toBe(false);
      const runtime = JSON.parse(readZipEntry(full.zipPath, 'state/runtime.json'));
      expect(runtime.host.language).toEqual(desktopLanguage);

      const standard = await handleBugReportCreate(
        makeDeps({ projectDir: brainDir, readLanguage: () => desktopLanguage }),
        { kind: 'create', level: 'standard' },
      );
      if (!standard.ok) throw new Error(`expected ok, got: ${standard.error}`);
      expect(JSON.parse(readZipEntry(standard.zipPath, 'sysinfo.json')).language).toEqual(
        desktopLanguage,
      );
    } finally {
      if (priorLang === undefined) delete process.env.LANG;
      else process.env.LANG = priorLang;
    }
  });

  test('standard level records the desktop host metadata in sysinfo and the manifest', async () => {
    const brainDir = makeBrainDir();
    const deps = makeDeps({ projectDir: brainDir });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const expected = {
      electronVersion: DESKTOP_META.version,
      packaged: false,
      channel: 'beta',
    };
    expect(JSON.parse(readZipEntry(result.zipPath, 'sysinfo.json')).desktop).toEqual(expected);
    expect(JSON.parse(readZipEntry(result.zipPath, 'MANIFEST.json')).sysinfo.desktop).toEqual(
      expected,
    );
  });

  test('create leaves process.env free of OK_DESKTOP_* — metadata is injected, never stamped', async () => {
    delete process.env.OK_DESKTOP_VERSION;
    delete process.env.OK_DESKTOP_PACKAGED;
    delete process.env.OK_DESKTOP_CHANNEL;
    const deps = makeDeps({ projectDir: makeBrainDir() });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'full' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(process.env.OK_DESKTOP_VERSION).toBeUndefined();
    expect(process.env.OK_DESKTOP_PACKAGED).toBeUndefined();
    expect(process.env.OK_DESKTOP_CHANNEL).toBeUndefined();
  });
});

describe('handleBugReportCreate — host state', () => {
  const STATE = `${JSON.stringify({ failures: [] })}\n`;

  test.each(['standard', 'full'] as const)(
    'a %s report carries the state the host supplies under state/',
    async (level) => {
      const deps = makeDeps({
        projectDir: makeBrainDir(),
        readStateFiles: async () => [{ name: 'agent-launch-failures.json', content: STATE }],
      });

      const result = await handleBugReportCreate(deps, { kind: 'create', level });

      if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
      expect(readZipEntry(result.zipPath, 'state/agent-launch-failures.json')).toBe(STATE);
    },
  );

  test('a host state that cannot be read is logged as left out, and the report still goes', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      logger: recorder.logger,
      readStateFiles: async () => {
        throw new Error('marker locked');
      },
    });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(
      listZipEntries(result.zipPath).some((e) => e.startsWith('state/agent-launch-failures')),
    ).toBe(false);
    expect(recorder.lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        payload: expect.objectContaining({ event: 'bug-report.host-state', attached: false }),
      }),
    );
  });
});

describe('handleBugReportCreate — no brain (system-wide)', () => {
  test('null projectDir degrades to a labeled system-wide bundle of user logs + sysinfo', async () => {
    const userLogsDir = makeTmpDir();
    writeFileSync(join(userLogsDir, 'desktop.log'), 'renderer line\n');
    const deps = makeDeps({ projectDir: null, userLogsDir });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(result.summary.systemWide).toBe(true);
    expect(result.summary.projectSlug).toBeNull();

    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain('logs/desktop.log');
    expect(entries).toContain('sysinfo.json');
    expect(entries.some((e) => e.startsWith('lockdir/'))).toBe(false);
    expect(entries.some((e) => e.startsWith('local-logs/'))).toBe(false);
  });

  test('defaults the destination to ~/.openknowledge/bug-reports/<timestamp>-bugreport.zip', () => {
    const fakeHome = makeTmpDir('ok-bugreport-home-');
    const userLogsDir = makeTmpDir();
    const driverDir = makeTmpDir('ok-bugreport-driver-');
    const handlerPath = resolve(import.meta.dirname, 'bug-report.ts');
    writeFileSync(
      join(driverDir, 'driver.ts'),
      [
        `import { handleBugReportCreate } from ${JSON.stringify(pathToFileURL(handlerPath).href)};`,
        'const result = await handleBugReportCreate(',
        `  { projectDir: null, desktopMeta: ${JSON.stringify(DESKTOP_META)}, userLogsDir: ${JSON.stringify(userLogsDir)} },`,
        "  { kind: 'create', level: 'standard' },",
        ');',
        'console.log(JSON.stringify(result));',
      ].join('\n'),
    );

    const stdout = execFileSync(process.execPath, [join(driverDir, 'driver.ts')], {
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
      encoding: 'utf-8',
    });
    const lines = stdout.trim().split('\n');
    const result = JSON.parse(lines[lines.length - 1] ?? '') as Awaited<
      ReturnType<typeof handleBugReportCreate>
    >;

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(dirname(result.zipPath)).toBe(join(fakeHome, '.openknowledge', 'bug-reports'));
    expect(result.zipPath.endsWith('-bugreport.zip')).toBe(true);
    expect(existsSync(result.zipPath)).toBe(true);
  });
});

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

interface IntakeStub {
  url: string;
  requests: RecordedRequest[];
  stop(): Promise<void>;
}

const SIGNED_HEADERS = {
  'x-signed-token': 'sig-verbatim-123',
  'cache-control': 'private, immutable',
};

const stubServers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    stubServers.map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
  stubServers.length = 0;
});

function startIntakeStub(
  overrides: {
    mintStatus?: number;
    mintBody?: unknown;
    stallMint?: boolean;
    putStatus?: number;
    stallPut?: boolean;
    completeStatus?: number;
    completeBody?: unknown;
    stallComplete?: boolean;
    screenshotMintStatus?: number;
    screenshotPutStatus?: number;
    screenshotMintBody?: unknown;
    recordingMintStatus?: number;
    recordingPutStatus?: number;
  } = {},
): Promise<IntakeStub> {
  const requests: RecordedRequest[] = [];
  let putCount = 0;
  let url = '';
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const method = req.method ?? '';
      const path = req.url ?? '';
      requests.push({ method, path, headers: { ...req.headers }, body: Buffer.concat(chunks) });
      const respond = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (method === 'POST' && path === '/api/bug-report') {
        if (overrides.stallMint === true) return;
        let mintedContentType: unknown;
        try {
          mintedContentType = (
            JSON.parse(Buffer.concat(chunks).toString('utf8')) as { contentType?: unknown }
          ).contentType;
        } catch {
          mintedContentType = undefined;
        }
        if (mintedContentType === 'image/png' && overrides.screenshotMintStatus !== undefined) {
          return respond(overrides.screenshotMintStatus, { error: 'screenshot mint refused' });
        }
        if (mintedContentType === 'image/png' && overrides.screenshotMintBody !== undefined) {
          return respond(200, overrides.screenshotMintBody);
        }
        if (
          String(mintedContentType).startsWith('video/') &&
          overrides.recordingMintStatus !== undefined
        ) {
          return respond(overrides.recordingMintStatus, { error: 'recording mint refused' });
        }
        respond(
          overrides.mintStatus ?? 200,
          overrides.mintBody ?? {
            uploadUrl: `${url}/upload/dest`,
            assetUrl: 'https://uploads.example.invalid/asset/dest',
            headers: SIGNED_HEADERS,
          },
        );
      } else if (method === 'PUT' && path === '/upload/dest') {
        if (overrides.stallPut === true) return;
        if (
          String(req.headers['content-type']).startsWith('video/') &&
          overrides.recordingPutStatus !== undefined
        ) {
          return respond(overrides.recordingPutStatus, { error: 'recording put refused' });
        }
        putCount += 1;
        if (putCount === 2 && overrides.screenshotPutStatus !== undefined) {
          return respond(overrides.screenshotPutStatus, { error: 'screenshot put refused' });
        }
        const putStatus = overrides.putStatus ?? 200;
        if (putStatus >= 300 && putStatus < 400) {
          res.writeHead(putStatus, { location: `${url}/redirected` });
          res.end();
        } else {
          respond(putStatus, {});
        }
      } else if (method === 'POST' && path === '/api/bug-report/complete') {
        if (overrides.stallComplete === true) return;
        respond(
          overrides.completeStatus ?? 200,
          overrides.completeBody ?? { reference: 'OK-1042' },
        );
      } else {
        respond(404, { error: 'unexpected request' });
      }
    });
  });
  stubServers.push(server);
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        fail(new Error('stub bound without a port'));
        return;
      }
      url = `http://127.0.0.1:${address.port}`;
      done({ url, requests, stop: () => new Promise((d) => server.close(() => d())) });
    });
  });
}

const SEND_HOST = { appVersion: '0.9.9-test.1', platform: 'darwin 25.4.0' };

function makeBugReportsRoot(): string {
  return makeTmpDir('ok-bugreport-root-');
}

function makeSendDeps(
  intakeBaseUrl: string | undefined,
  bugReportsRoot: string,
): BugReportSendDeps {
  return { intakeBaseUrl, bugReportsRoot, ...SEND_HOST };
}

const SEND_METADATA = {
  level: 'standard' as const,
  systemWide: false,
  projectSlug: 'ipc-proj',
  note: 'the editor froze',
};

function makeZipFixture(bugReportsRoot: string): string {
  const bytes = Buffer.alloc(2048);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) % 256;
  const zipPath = join(bugReportsRoot, '2026-07-15T18-30-00-000Z-bugreport.zip');
  writeFileSync(zipPath, bytes);
  return zipPath;
}

function makeSendRig(
  intakeBaseUrl: string | undefined,
  screenshotPng?: Buffer,
): {
  deps: BugReportSendDeps;
  zipPath: string;
} {
  const bugReportsRoot = makeBugReportsRoot();
  const deps = makeSendDeps(intakeBaseUrl, bugReportsRoot);
  return {
    deps: screenshotPng === undefined ? deps : { ...deps, screenshotPngBytes: () => screenshotPng },
    zipPath: makeZipFixture(bugReportsRoot),
  };
}

const SCREENSHOT_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x09]);

describe('production report destinations', () => {
  const trusted = {
    uploadUrl: 'https://storage.googleapis.com/linear-upload/report',
    assetUrl: 'https://uploads.linear.app/report',
    headers: { 'cache-control': 'private', 'x-linear-upload': 'v1' },
  };

  test.each([
    { uploadUrl: 'https://unrelated.invalid/report' },
    { uploadUrl: 'https://storage.googleapis.com.invalid/report' },
    { uploadUrl: 'https://user@storage.googleapis.com/report' },
    { uploadUrl: 'http://localhost/report' },
    { uploadUrl: 'https://uploads.linear.app:8080/report' },
    { assetUrl: 'https://unrelated.invalid/report' },
    { headers: { Host: 'unrelated.invalid' } },
  ])('refuses an unexpected upload instruction before sending the ZIP: %o', async (change) => {
    const { deps, zipPath } = makeSendRig(DEFAULT_BUG_REPORT_INTAKE_URL);
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ ...trusted, ...change }));
    try {
      const result = await handleBugReportSend(deps, {
        kind: 'send',
        zipPath,
        metadata: SEND_METADATA,
      });
      expect(result).toMatchObject({ ok: false, reason: 'send-failed' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(existsSync(zipPath)).toBe(true);
    } finally {
      send.mockRestore();
    }
  });

  test('an untrusted screenshot destination is skipped without losing the report', async () => {
    const { deps, zipPath } = makeSendRig(DEFAULT_BUG_REPORT_INTAKE_URL, SCREENSHOT_PNG);
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(trusted))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({ ...trusted, uploadUrl: 'https://other.invalid/screenshot' }),
      )
      .mockResolvedValue(Response.json({ reference: 'OK-1042' }));
    try {
      const result = await handleBugReportSend(deps, {
        kind: 'send',
        zipPath,
        metadata: SEND_METADATA,
        includeScreenshot: true,
      });
      expect(result).toEqual({ ok: true, reference: 'OK-1042' });
      expect(send.mock.calls.map(([target]) => String(target))).toEqual([
        'https://openknowledge.ai/api/bug-report',
        trusted.uploadUrl,
        'https://openknowledge.ai/api/bug-report',
        'https://openknowledge.ai/api/bug-report/complete',
      ]);
    } finally {
      send.mockRestore();
    }
  });

  test('accepted storage and Linear destinations work without following redirects', async () => {
    const { deps, zipPath } = makeSendRig(DEFAULT_BUG_REPORT_INTAKE_URL);
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(trusted))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ reference: 'OK-1042' }));
    try {
      const result = await handleBugReportSend(deps, {
        kind: 'send',
        zipPath,
        metadata: SEND_METADATA,
      });
      expect(result).toEqual({ ok: true, reference: 'OK-1042' });
      expect(send.mock.calls.map(([target, init]) => [String(target), init?.redirect])).toEqual([
        ['https://openknowledge.ai/api/bug-report', 'manual'],
        [trusted.uploadUrl, 'manual'],
        ['https://openknowledge.ai/api/bug-report/complete', 'manual'],
      ]);
    } finally {
      send.mockRestore();
    }
  });
});

describe('resolveBugReportIntakeUrl', () => {
  test('an explicit env URL always wins', () => {
    const envUrl = 'https://intake.example.test';
    expect(resolveBugReportIntakeUrl({ envUrl })).toBe(envUrl);
  });

  test('no env falls back to the production intake (dev included — PRD-7611)', () => {
    expect(resolveBugReportIntakeUrl({ envUrl: undefined })).toBe(DEFAULT_BUG_REPORT_INTAKE_URL);
  });

  test('an empty or whitespace env value is treated as unset', () => {
    expect(resolveBugReportIntakeUrl({ envUrl: '' })).toBe(DEFAULT_BUG_REPORT_INTAKE_URL);
    expect(resolveBugReportIntakeUrl({ envUrl: '   ' })).toBe(DEFAULT_BUG_REPORT_INTAKE_URL);
  });

  test('a surrounding-whitespace env value is trimmed', () => {
    expect(resolveBugReportIntakeUrl({ envUrl: '  https://x.test  ' })).toBe('https://x.test');
  });
});

describe('handleBugReportSend — inline screenshot upload', () => {
  test('uploads the screenshot as its own asset and passes its URL to completion', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });

    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report/complete',
    ]);

    const [, , imageMint, imagePut, complete] = stub.requests;
    expect(JSON.parse(imageMint?.body.toString('utf8') ?? '')).toEqual({
      filename: 'screenshot.png',
      sizeBytes: SCREENSHOT_PNG.byteLength,
      contentType: 'image/png',
      metadata: { ...SEND_METADATA, ...SEND_HOST },
    });
    expect(imagePut?.headers['content-type']).toBe('image/png');
    expect(imagePut?.body.equals(SCREENSHOT_PNG)).toBe(true);

    expect(JSON.parse(complete?.body.toString('utf8') ?? '')).toMatchObject({
      screenshotAssetUrl: 'https://uploads.example.invalid/asset/dest',
    });
  });

  test('omits the screenshot key entirely when no capture is available', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests).toHaveLength(3);
    const body = JSON.parse(stub.requests[2]?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('screenshotAssetUrl' in body).toBe(false);
  });

  test('still files the report when the screenshot PUT is refused', async () => {
    const stub = await startIntakeStub({ screenshotPutStatus: 500 });
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report/complete',
    ]);
    const body = JSON.parse(stub.requests[4]?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('screenshotAssetUrl' in body).toBe(false);
  });

  test('files the report when the screenshot mint body is malformed', async () => {
    const stub = await startIntakeStub({ screenshotMintBody: { nope: true } });
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report',
      'POST /api/bug-report/complete',
    ]);
  });

  test('refuses a screenshot upload URL that is not https', async () => {
    const stub = await startIntakeStub({
      screenshotMintBody: {
        uploadUrl: 'http://insecure.example.invalid/upload',
        assetUrl: 'https://uploads.example.invalid/asset/dest',
        headers: {},
      },
    });
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests.some((r) => r.path.includes('insecure'))).toBe(false);
    const body = JSON.parse(stub.requests[3]?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('screenshotAssetUrl' in body).toBe(false);
  });

  test('does not upload the screenshot when the reporter did not include it', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: false,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests).toHaveLength(3);
    const body = JSON.parse(stub.requests[2]?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('screenshotAssetUrl' in body).toBe(false);
  });

  test('does not upload the screenshot when consent is absent (list retry)', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests).toHaveLength(3);
  });

  test('still files the report when the screenshot mint is refused', async () => {
    const stub = await startIntakeStub({ screenshotMintStatus: 400 });
    const { deps, zipPath } = makeSendRig(stub.url, SCREENSHOT_PNG);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report',
      'POST /api/bug-report/complete',
    ]);
    const body = JSON.parse(stub.requests[3]?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('screenshotAssetUrl' in body).toBe(false);
  });
});

describe('bug-report screenshot hold — two reports composed from one window', () => {
  const SCREENSHOT_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0a, 0x0a]);
  const SCREENSHOT_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0b, 0x0b]);

  test('a retried send uploads its own capture, not that of a report composed after it', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();
    const SENDER_ID = 7;
    const windowStore = new Map<number, BugReportScreenshotEntry>();
    const capture = (png: Buffer) =>
      windowStore.set(SENDER_ID, { png, cleanup: () => windowStore.delete(SENDER_ID) });
    const hold = createBugReportMediaHold();
    const createDeps = (zipName: string): BugReportCreateDeps => ({
      projectDir: null,
      readDiagnosticsRecord: () => DEFAULT_DIAGNOSTICS_RECORD,
      desktopMeta: DESKTOP_META,
      outputPath: join(bugReportsRoot, zipName),
      userLogsDir: makeTmpDir(),
      screenshotPngBytes: () => windowStore.get(SENDER_ID)?.png ?? null,
      onScreenshotStaged: (reportId, png) => hold.remember(reportId, png, SENDER_ID),
    });

    capture(SCREENSHOT_A);
    const reportA = await handleBugReportCreate(
      createDeps('2026-07-15T18-30-00-000Z-bugreport.zip'),
      { kind: 'create', level: 'standard', includeScreenshot: true },
    );
    if (!reportA.ok) throw new Error(`expected report A to build, got: ${reportA.error}`);

    capture(SCREENSHOT_B);
    const reportB = await handleBugReportCreate(
      createDeps('2026-07-15T18-31-00-000Z-bugreport.zip'),
      { kind: 'create', level: 'standard', includeScreenshot: true },
    );
    if (!reportB.ok) throw new Error(`expected report B to build, got: ${reportB.error}`);

    expect(readZipEntryBytes(reportA.zipPath, 'extra/screenshot.png').equals(SCREENSHOT_A)).toBe(
      true,
    );
    expect(readZipEntryBytes(reportB.zipPath, 'extra/screenshot.png').equals(SCREENSHOT_B)).toBe(
      true,
    );

    const result = await handleBugReportSend(
      {
        ...makeSendDeps(stub.url, bugReportsRoot),
        screenshotPngBytes: (reportId) => hold.read(reportId),
      },
      {
        kind: 'send',
        zipPath: reportA.zipPath,
        metadata: SEND_METADATA,
        includeScreenshot: true,
      },
    );

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const imagePut = stub.requests[3];
    expect(imagePut?.headers['content-type']).toBe('image/png');
    expect(imagePut?.body.equals(SCREENSHOT_A)).toBe(true);
  });

  test('create files the capture under the report id, and files nothing without one', async () => {
    const hold = createBugReportMediaHold();
    const reportsDir = makeTmpDir();
    const holdDeps = (zipName: string) =>
      makeDeps({
        outputPath: join(reportsDir, zipName),
        screenshotPngBytes: () => SCREENSHOT_A,
        onScreenshotStaged: (reportId, png) => hold.remember(reportId, png, 7),
      });

    const withCapture = await handleBugReportCreate(holdDeps('opted-in-bugreport.zip'), {
      kind: 'create',
      level: 'standard',
      includeScreenshot: true,
    });
    if (!withCapture.ok) throw new Error(`expected ok, got: ${withCapture.error}`);
    expect(hold.read(basename(withCapture.zipPath))?.equals(SCREENSHOT_A)).toBe(true);

    const optedOut = await handleBugReportCreate(holdDeps('opted-out-bugreport.zip'), {
      kind: 'create',
      level: 'standard',
    });
    if (!optedOut.ok) throw new Error(`expected ok, got: ${optedOut.error}`);
    expect(hold.read(basename(optedOut.zipPath))).toBeNull();
  });

  test('a create whose screenshot bookkeeping throws still succeeds, logger included', async () => {
    const result = await handleBugReportCreate(
      makeDeps({
        screenshotPngBytes: () => SCREENSHOT_A,
        onScreenshotStaged: () => {
          throw new Error('hold refused the capture');
        },
        logger: {
          info: () => {},
          warn: () => {
            throw new Error('logger is down');
          },
        },
      }),
      { kind: 'create', level: 'standard', includeScreenshot: true },
    );

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(existsSync(result.zipPath)).toBe(true);
    expect(readZipEntryBytes(result.zipPath, 'extra/screenshot.png').equals(SCREENSHOT_A)).toBe(
      true,
    );
  });

  test('an unknown report reads as null rather than as some other report', () => {
    const hold = createBugReportMediaHold();
    hold.remember('report-a', SCREENSHOT_A, 7);

    expect(hold.read('report-never-created')).toBeNull();
    hold.forget('report-a');
    expect(hold.read('report-a')).toBeNull();
  });

  test('reading is non-destructive, so a failed send leaves the bytes for the retry', () => {
    const hold = createBugReportMediaHold();
    hold.remember('report-a', SCREENSHOT_A, 7);

    expect(hold.read('report-a')?.equals(SCREENSHOT_A)).toBe(true);
    expect(hold.read('report-a')?.equals(SCREENSHOT_A)).toBe(true);
    expect(hold.read('report-a')?.equals(SCREENSHOT_A)).toBe(true);
  });

  test('the hold evicts oldest-first at the cap, and re-filing refreshes recency', () => {
    const hold = createBugReportMediaHold({ maxReports: 2 });
    hold.remember('one', Buffer.from([1]), 7);
    hold.remember('two', Buffer.from([2]), 7);
    hold.remember('one', Buffer.from([1]), 7);
    hold.remember('three', Buffer.from([3]), 7);

    expect(hold.read('two')).toBeNull();
    expect(hold.read('one')?.equals(Buffer.from([1]))).toBe(true);
    expect(hold.read('three')?.equals(Buffer.from([3]))).toBe(true);
  });

  test('an eviction names the report it dropped, so triage can tell it from a stale retry', () => {
    const evicted: string[] = [];
    const hold = createBugReportMediaHold({
      maxReports: 1,
      onEvict: (reportId) => evicted.push(reportId),
    });

    hold.remember('first', Buffer.from([1]), 7);
    hold.remember('second', Buffer.from([2]), 7);

    expect(evicted).toEqual(['first']);
    hold.forget('second');
    expect(evicted).toEqual(['first']);
  });

  test('losing a window drops every report it composed and nothing another window did', () => {
    const hold = createBugReportMediaHold();
    hold.remember('from-window-7-a', Buffer.from([1]), 7);
    hold.remember('from-window-7-b', Buffer.from([2]), 7);
    hold.remember('from-window-9', Buffer.from([3]), 9);

    hold.forgetOwner(7);

    expect(hold.read('from-window-7-a')).toBeNull();
    expect(hold.read('from-window-7-b')).toBeNull();
    expect(hold.read('from-window-9')?.equals(Buffer.from([3]))).toBe(true);
  });
});

describe('handleBugReportSend — upload happy path', () => {
  test('runs mint, direct PUT with verbatim signed headers, and completion, returning the reference', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });

    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report/complete',
    ]);

    const [mint, put, complete] = stub.requests;
    expect(mint?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(mint?.body.toString('utf8') ?? '')).toEqual({
      filename: '2026-07-15T18-30-00-000Z-bugreport.zip',
      sizeBytes: 2048,
      contentType: 'application/zip',
      metadata: { ...SEND_METADATA, ...SEND_HOST },
    });

    expect(put?.headers['x-signed-token']).toBe('sig-verbatim-123');
    expect(put?.headers['cache-control']).toBe('private, immutable');
    expect(put?.headers['content-type']).toBe('application/zip');
    expect(put?.body.equals(readFileSync(zipPath))).toBe(true);

    expect(JSON.parse(complete?.body.toString('utf8') ?? '')).toEqual({
      assetUrl: 'https://uploads.example.invalid/asset/dest',
      metadata: { ...SEND_METADATA, ...SEND_HOST },
    });
  });
});

describe('handleBugReportSend — zip path containment', () => {
  test('a zipPath outside the bug-reports root is refused before any read or network attempt', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();
    const outsideZip = makeZipFixture(makeTmpDir('ok-bugreport-outside-'));

    const result = await handleBugReportSend(makeSendDeps(stub.url, bugReportsRoot), {
      kind: 'send',
      zipPath: outsideZip,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.reason).toBe('send-failed');
    expect(result.fallback.mailtoUrl).not.toContain(encodeURIComponent(outsideZip));
    expect(result.fallback.mailtoUrl.startsWith('mailto:support@openknowledge.com?')).toBe(true);
    expect(stub.requests).toHaveLength(0);
  });

  test('a traversal escape through the root is refused', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();

    const result = await handleBugReportSend(makeSendDeps(stub.url, bugReportsRoot), {
      kind: 'send',
      zipPath: `${bugReportsRoot}/../escape.zip`,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
  });

  test('a relative zipPath is refused', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();

    const result = await handleBugReportSend(makeSendDeps(stub.url, bugReportsRoot), {
      kind: 'send',
      zipPath: 'report.zip',
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
  });

  test('a symlink inside the bug-reports root that targets a file outside is refused', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();
    const outsideZip = makeZipFixture(makeTmpDir('ok-bugreport-outside-'));
    const linkPath = join(bugReportsRoot, 'escape-link.zip');
    symlinkSync(outsideZip, linkPath);

    const result = await handleBugReportSend(makeSendDeps(stub.url, bugReportsRoot), {
      kind: 'send',
      zipPath: linkPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.fallback.mailtoUrl).not.toContain(encodeURIComponent(linkPath));
    expect(stub.requests).toHaveLength(0);
  });
});

describe('handleBugReportSend — transport hardening', () => {
  test('a stalled mint request hits the timeout ceiling and falls back', async () => {
    const stub = await startIntakeStub({ stallMint: true });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(
      { ...rig.deps, timeouts: { mintMs: 50 } },
      { kind: 'send', zipPath: rig.zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.fallback.mailtoUrl.startsWith('mailto:support@openknowledge.com?')).toBe(true);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/bug-report']);
  });

  test('a stalled PUT hits the upload timeout ceiling and falls back before completion', async () => {
    const stub = await startIntakeStub({ stallPut: true });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(
      { ...rig.deps, timeouts: { putMs: 50 } },
      { kind: 'send', zipPath: rig.zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
    ]);
  });

  test('a stalled completion request hits the timeout ceiling and falls back', async () => {
    const stub = await startIntakeStub({ stallComplete: true });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(
      { ...rig.deps, timeouts: { completeMs: 50 } },
      { kind: 'send', zipPath: rig.zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report/complete',
    ]);
  });

  test('a completion 503 falls back after all three requests fired', async () => {
    const stub = await startIntakeStub({ completeStatus: 503 });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
      'POST /api/bug-report/complete',
    ]);
  });

  test('a PUT redirect is treated as failure and never followed', async () => {
    const stub = await startIntakeStub({ putStatus: 302 });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
    ]);
  });

  test('a non-loopback http intake URL is refused and falls back', async () => {
    const rig = makeSendRig('http://intake.example.invalid');

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.fallback.mailtoUrl).toContain(encodeURIComponent(rig.zipPath));
  });

  test('a mint response naming a non-loopback http upload URL is refused before any bytes are PUT', async () => {
    const stub = await startIntakeStub({
      mintBody: {
        uploadUrl: 'http://uploads.example.invalid/dest',
        assetUrl: 'https://uploads.example.invalid/asset/dest',
        headers: SIGNED_HEADERS,
      },
    });
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/bug-report']);
  });

  test('a zip over the upload size ceiling is refused before any read or network attempt', async () => {
    const stub = await startIntakeStub();
    const bugReportsRoot = makeBugReportsRoot();
    const zipPath = join(bugReportsRoot, 'huge.zip');
    writeFileSync(zipPath, 'zip');
    truncateSync(zipPath, MAX_UPLOAD_ZIP_BYTES + 1);

    const result = await handleBugReportSend(makeSendDeps(stub.url, bugReportsRoot), {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.reason).toBe('send-failed');
    expect(result.fallback.mailtoUrl.startsWith('mailto:support@openknowledge.com?')).toBe(true);
    expect(stub.requests).toHaveLength(0);
  });

  test('parseTransportSafeUrl admits https anywhere and http only on loopback', () => {
    expect(parseTransportSafeUrl('https://openknowledge.ai')).not.toBeNull();
    expect(parseTransportSafeUrl('http://127.0.0.1:8080')).not.toBeNull();
    expect(parseTransportSafeUrl('http://localhost:8080')).not.toBeNull();
    expect(parseTransportSafeUrl('http://[::1]:8080')).not.toBeNull();
    expect(parseTransportSafeUrl('http://intake.example.com')).toBeNull();
    expect(parseTransportSafeUrl('ftp://openknowledge.ai')).toBeNull();
    expect(parseTransportSafeUrl('not a url')).toBeNull();
  });
});

describe('handleBugReportSend — note redaction off the bundle path', () => {
  const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwx';

  test('a secret in the note is scrubbed from the mint and completion metadata', async () => {
    const stub = await startIntakeStub();
    const rig = makeSendRig(stub.url);

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: { ...SEND_METADATA, note: `it broke right after I pasted ${SECRET}` },
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const [mint, , complete] = stub.requests;
    for (const body of [mint?.body, complete?.body]) {
      const wire = JSON.parse(body?.toString('utf8') ?? '') as {
        metadata: { note?: string };
      };
      expect(wire.metadata.note).toContain('[REDACTED-ANTHROPIC]');
      expect(wire.metadata.note).not.toContain(SECRET);
    }
  });

  test('a secret in the note is scrubbed from the mailto fallback body', async () => {
    const rig = makeSendRig(undefined);

    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: { ...SEND_METADATA, note: `my key is ${SECRET}` },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.fallback.mailtoUrl).toContain(encodeURIComponent('[REDACTED-ANTHROPIC]'));
    expect(result.fallback.mailtoUrl).not.toContain(encodeURIComponent(SECRET));
    expect(result.fallback.mailtoUrl).toContain(encodeURIComponent(rig.zipPath));
  });
});

describe('handleBugReportSend — email fallback', () => {
  test('unconfigured endpoint resolves to the email-draft path with the exact prefilled mailto, which clears the openExternal gate', async () => {
    const { deps, zipPath } = makeSendRig(undefined);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    const expectedBody = [
      'the editor froze',
      '',
      'Please attach the report file saved at:',
      zipPath,
      '',
      'App version: 0.9.9-test.1',
      'Platform: darwin 25.4.0',
      'Project: ipc-proj',
      'Detail level: standard',
    ].join('\n');
    const expectedMailto = `mailto:support@openknowledge.com?subject=${encodeURIComponent(
      'OpenKnowledge bug report (v0.9.9-test.1)',
    )}&body=${encodeURIComponent(expectedBody)}`;
    expect(result).toEqual({
      ok: false,
      reason: 'email-draft',
      fallback: { mailtoUrl: expectedMailto },
    });
    if (result.ok) throw new Error('expected fallback');

    const opened: string[] = [];
    const openExternal = handleShellOpenExternal({
      openExternal: async (url) => {
        opened.push(url);
      },
    });
    await openExternal(result.fallback.mailtoUrl);
    expect(opened).toEqual([expectedMailto]);
  });

  test('a mint rejection (oversize 413) falls back with the note preserved, after only the mint request', async () => {
    const stub = await startIntakeStub({ mintStatus: 413 });

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.reason).toBe('send-failed');
    expect(result.fallback.mailtoUrl).toContain(encodeURIComponent('the editor froze'));
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/bug-report']);
  });

  test('a network error (endpoint unreachable) falls back instead of throwing', async () => {
    const stub = await startIntakeStub();
    await stub.stop();

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.fallback.mailtoUrl.startsWith('mailto:support@openknowledge.com?')).toBe(true);
  });

  test('a failed PUT falls back and never fires the completion call', async () => {
    const stub = await startIntakeStub({ putStatus: 500 });

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'POST /api/bug-report',
      'PUT /upload/dest',
    ]);
  });

  test('a malformed mint response (missing uploadUrl) falls back', async () => {
    const stub = await startIntakeStub({ mintBody: { assetUrl: 'x', headers: {} } });

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /api/bug-report']);
  });

  test('a completion response without a reference falls back', async () => {
    const stub = await startIntakeStub({ completeBody: { filed: true } });

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(3);
  });

  test('a malformed renderer payload falls back to a generic mailto without touching the network', async () => {
    const stub = await startIntakeStub();

    const rig = makeSendRig(stub.url);
    const result = await handleBugReportSend(rig.deps, {
      kind: 'send',
      zipPath: rig.zipPath,
      metadata: { ...SEND_METADATA, level: 'verbose' },
    } as unknown as Parameters<typeof handleBugReportSend>[1]);

    const degenerateBody = ['App version: 0.9.9-test.1', 'Platform: darwin 25.4.0'].join('\n');
    expect(result).toEqual({
      ok: false,
      reason: 'send-failed',
      fallback: {
        mailtoUrl: `mailto:support@openknowledge.com?subject=${encodeURIComponent(
          'OpenKnowledge bug report (v0.9.9-test.1)',
        )}&body=${encodeURIComponent(degenerateBody)}`,
      },
    });
    expect(stub.requests).toHaveLength(0);
  });
});

describe('handleBugReportCreate — crash-dump opt-in', () => {
  test('includeCrashDump bundles the newest minidump byte-for-byte under extra/', async () => {
    const dumpPath = join(makeTmpDir(), 'renderer-crash.dmp');
    const dumpBytes = Buffer.concat([
      Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0x00, 0xff, 0xfe, 0x01]),
      Buffer.from('sk-ant-api03-abcdefghijklmnopqrstuvwx'),
      Buffer.from([0x00, 0x9c]),
    ]);
    writeFileSync(dumpPath, dumpBytes);
    const deps = makeDeps({ newestMinidumpForReport: () => dumpLookup(dumpPath) });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/renderer-crash.dmp');
    expect(readZipEntryBytes(result.zipPath, 'extra/renderer-crash.dmp').equals(dumpBytes)).toBe(
      true,
    );
  });

  test('the decision line names the accessibility mode the crashed process ran with', async () => {
    const mode = 'kNativeAPIs | kWebContents | kInlineTextBoxes | kExtendedPropert';
    const dumpPath = join(makeTmpDir(), 'renderer-crash.dmp');
    writeFileSync(
      dumpPath,
      buildMinidump(['/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge'], {
        annotationObjects: [{}, { ax_mode: mode, process_type: 'renderer' }],
      }),
    );
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({
      event: 'bug-report.minidump-decision',
      accessibilityMode: mode,
      accessibilityModeParseFailed: false,
    });
  });

  test('a dump that names no accessibility mode records an explicit null', async () => {
    const dumpPath = join(makeTmpDir(), 'renderer-crash.dmp');
    writeFileSync(dumpPath, 'dump-bytes');
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toHaveProperty('accessibilityMode');
    expect(recorder.intent()?.payload.accessibilityMode).toBeNull();
  });

  test('a report with no dump in play carries no accessibility field at all', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(null),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).not.toHaveProperty('accessibilityMode');
    expect(recorder.intent()?.payload).not.toHaveProperty('accessibilityModeParseFailed');
  });

  test('without the opt-in no minidump is included even when one exists', async () => {
    const dumpPath = join(makeTmpDir(), 'renderer-crash.dmp');
    writeFileSync(dumpPath, 'dump-bytes');
    const deps = makeDeps({ newestMinidumpForReport: () => dumpLookup(dumpPath) });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
  });

  test('opting in with no relevant dump on disk still builds the bundle', async () => {
    const deps = makeDeps({ newestMinidumpForReport: () => dumpLookup(null) });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
  });

  test('an opted-in dump that vanished before staging is warned about, never dropped silently', async () => {
    const vanishedDump = join(makeTmpDir(), 'already-cleaned.dmp');
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(vanishedDump),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
    const collectorWarn = recorder.lines.find((l) => l.payload.sourcePath !== undefined);
    expect(collectorWarn?.payload.sourcePath).toBe(vanishedDump);
    expect(recorder.outcome()?.payload.reason).toBe('stage-failed');
  });

  test('a non-boolean includeCrashDump is refused as invalid-request', async () => {
    const deps = makeDeps({ newestMinidumpForReport: () => dumpLookup('/never-read.dmp') });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: 'yes',
    } as unknown as Parameters<typeof handleBugReportCreate>[1]);

    expect(result).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportCreate — crash-dump decision record', () => {
  function seedDump(name = 'renderer-crash.dmp', bytes = Buffer.from([0x4d, 0x44, 0x4d, 0x50])) {
    const dumpPath = join(makeTmpDir(), name);
    writeFileSync(dumpPath, bytes);
    return dumpPath;
  }

  function makeFileLogger(userLogsDir: string) {
    const logPath = join(userLogsDir, 'desktop.2026-01-01.log');
    const write = (level: 'info' | 'warn') => (payload: object, message: string) => {
      appendFileSync(logPath, `${JSON.stringify({ level, ...payload, msg: message })}\n`);
    };
    return { info: write('info'), warn: write('warn') };
  }

  function makeDeferredFileLogger(userLogsDir: string) {
    const logPath = join(userLogsDir, 'desktop.2026-01-01.log');
    writeFileSync(logPath, `${JSON.stringify({ level: 'info', msg: 'app ready' })}\n`);
    const buffered: string[] = [];
    const write = (level: 'info' | 'warn') => (payload: object, message: string) => {
      buffered.push(`${JSON.stringify({ level, ...payload, msg: message })}\n`);
    };
    return {
      logger: { info: write('info'), warn: write('warn') },
      flush: () => {
        appendFileSync(logPath, buffered.join(''));
        buffered.length = 0;
      },
    };
  }

  function decisionsInBundle(zipPath: string): Record<string, unknown>[] {
    return readZipEntry(zipPath, 'logs/desktop.2026-01-01.log')
      .split('\n')
      .filter((l) => l.includes('bug-report.minidump-decision'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  test('the intent record is inside the bundle it explains, not some later one', async () => {
    const userLogsDir = makeTmpDir();
    const deps = makeDeps({
      userLogsDir,
      logger: makeFileLogger(userLogsDir),
      newestMinidumpForReport: () => dumpLookup(null, 1, 0),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(decisionsInBundle(result.zipPath)).toEqual([
      expect.objectContaining({ phase: 'intent', reason: 'none-available', requested: true }),
    ]);
  });

  test('against a buffering destination only the drain gets the intent into the bundle', async () => {
    const userLogsDir = makeTmpDir();
    const deferred = makeDeferredFileLogger(userLogsDir);
    const deps = makeDeps({
      userLogsDir,
      logger: deferred.logger,
      flushLogger: deferred.flush,
      newestMinidumpForReport: () => dumpLookup(null, 1, 0),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(decisionsInBundle(result.zipPath)).toEqual([
      expect.objectContaining({ phase: 'intent', reason: 'none-available', requested: true }),
    ]);
  });

  test('an on-hand dump leaves an intent record the bundle can be read against', async () => {
    const userLogsDir = makeTmpDir();
    const deps = makeDeps({
      userLogsDir,
      logger: makeFileLogger(userLogsDir),
      newestMinidumpForReport: () => dumpLookup(seedDump()),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(decisionsInBundle(result.zipPath)).toEqual([
      expect.objectContaining({ phase: 'intent', reason: 'staging' }),
    ]);
    expect(listZipEntries(result.zipPath)).toContain('extra/renderer-crash.dmp');
  });

  test('the full level puts the intent in the bundle and leaves the outcome out', async () => {
    const userLogsDir = makeTmpDir();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      userLogsDir,
      logger: makeFileLogger(userLogsDir),
      newestMinidumpForReport: () => dumpLookup(seedDump()),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'full',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(decisionsInBundle(result.zipPath)).toEqual([
      expect.objectContaining({ phase: 'intent', reason: 'staging' }),
    ]);
    expect(result.summary.files).toContain('extra/renderer-crash.dmp');
    expect(listZipEntries(result.zipPath)).toContain('extra/renderer-crash.dmp');
  });

  test('a staged dump records attached at outcome, with the size read up front', async () => {
    const dumpPath = seedDump();
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({
      event: 'bug-report.minidump-decision',
      phase: 'intent',
      requested: true,
      reason: 'staging',
      minidumpAvailable: true,
      sizeBytes: 4,
    });
    expect(recorder.intent()?.payload).not.toHaveProperty('attached');
    expect(recorder.outcome()?.level).toBe('info');
    expect(recorder.outcome()?.payload).toMatchObject({
      phase: 'outcome',
      attached: true,
      reason: 'attached',
      sizeBytes: 4,
    });
  });

  test('the production level — a crash invite sends full — still infers attached', async () => {
    const dumpPath = seedDump();
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'full',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/renderer-crash.dmp');
    expect(recorder.outcome()?.payload).toMatchObject({ attached: true, reason: 'attached' });
  });

  test('the full level records stage-failed rather than failing the whole report', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      projectDir: makeBrainDir(),
      newestMinidumpForReport: () => dumpLookup(join(makeTmpDir(), 'already-cleaned.dmp')),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'full',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.outcome()?.level).toBe('warn');
    expect(recorder.outcome()?.payload).toMatchObject({ reason: 'stage-failed' });
  });

  test('unchecking the offered box records declined without consulting the lookup', async () => {
    const recorder = makeLogRecorder();
    let lookupCalls = 0;
    const deps = makeDeps({
      newestMinidumpForReport: () => {
        lookupCalls += 1;
        return dumpLookup(seedDump());
      },
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: false,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({
      requested: false,
      reason: 'declined',
    });
    expect(recorder.outcome()).toBeUndefined();
    expect(lookupCalls).toBe(0);
    expect(recorder.intent()?.payload).not.toHaveProperty('minidumpAvailable');
  });

  test('a report with no crash checkbox in play records not-offered', async () => {
    const recorder = makeLogRecorder();
    let lookupCalls = 0;
    const deps = makeDeps({
      newestMinidumpForReport: () => {
        lookupCalls += 1;
        return dumpLookup(null);
      },
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({
      requested: false,
      reason: 'not-offered',
    });
    expect(recorder.outcome()).toBeUndefined();
    expect(lookupCalls).toBe(0);
  });

  test('opting in with nothing attachable records none-available plus what was skipped', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(null, 2, 1),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({
      requested: true,
      reason: 'none-available',
      minidumpAvailable: false,
      foreignDumpsIgnored: 2,
      unreadableDumpsSkipped: 1,
    });
    expect(recorder.intent()?.payload).not.toHaveProperty('sizeBytes');
    expect(recorder.outcome()).toBeUndefined();
  });

  test('a dump that never reached the bundle records stage-failed at warn level', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(join(makeTmpDir(), 'already-cleaned.dmp')),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(recorder.intent()?.payload).toMatchObject({ reason: 'staging' });
    expect(recorder.outcome()?.level).toBe('warn');
    expect(recorder.outcome()?.payload).toMatchObject({
      requested: true,
      attached: false,
      reason: 'stage-failed',
      minidumpAvailable: true,
    });
  });

  test('a screenshot riding along in extra/ does not make an absent dump read as attached', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(join(makeTmpDir(), 'already-cleaned.dmp')),
      screenshotPngBytes: () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      includeScreenshot: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/screenshot.png');
    expect(recorder.outcome()?.payload.reason).toBe('stage-failed');
  });

  test('a dump and a screenshot both staged still records attached', async () => {
    const dumpPath = seedDump();
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      screenshotPngBytes: () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      includeScreenshot: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/screenshot.png');
    expect(recorder.outcome()?.payload.reason).toBe('attached');
  });

  test('a rejected request records nothing — no decision was ever made', async () => {
    const recorder = makeLogRecorder();
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup('/never-read.dmp'),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: 'yes',
    } as unknown as Parameters<typeof handleBugReportCreate>[1]);

    expect(result.ok).toBe(false);
    expect(recorder.decisions()).toEqual([]);
  });

  test('a bundle that failed to build still records the intent, but no outcome', async () => {
    const recorder = makeLogRecorder();
    const blockedRoot = makeTmpDir();
    writeFileSync(join(blockedRoot, 'blocker'), 'not-a-directory');
    const deps = makeDeps({
      outputPath: join(blockedRoot, 'blocker', 'report.zip'),
      newestMinidumpForReport: () => dumpLookup(seedDump()),
      logger: recorder.logger,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    expect(result.ok).toBe(false);
    expect(recorder.intent()?.payload).toMatchObject({ reason: 'staging' });
    expect(recorder.outcome()).toBeUndefined();
  });

  test('a sink that throws on the decision records never fails the report', async () => {
    let thrown = 0;
    const throwOnDecision = (payload: Record<string, unknown>) => {
      if (payload.event !== 'bug-report.minidump-decision') return;
      thrown += 1;
      throw new Error('log sink is down');
    };
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(seedDump()),
      logger: { info: throwOnDecision, warn: throwOnDecision },
      flushLogger: () => {
        throw new Error('drain failed');
      },
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/renderer-crash.dmp');
    expect(thrown).toBe(2);
  });

  test('no decision record on any branch names the dump', async () => {
    const dumpName = 'renderer-crash-0BADF00D.dmp';
    const branches: Array<{
      lookupPath: string | null;
      request: Partial<OkBugReportCreateRequest>;
    }> = [
      { lookupPath: null, request: {} },
      { lookupPath: seedDump(dumpName), request: { includeCrashDump: false } },
      { lookupPath: null, request: { includeCrashDump: true } },
      { lookupPath: seedDump(dumpName), request: { includeCrashDump: true } },
      { lookupPath: join(makeTmpDir(), dumpName), request: { includeCrashDump: true } },
    ];

    const seen = new Set<string>();
    for (const branch of branches) {
      const recorder = makeLogRecorder();
      const deps = makeDeps({
        newestMinidumpForReport: () => dumpLookup(branch.lookupPath),
        logger: recorder.logger,
      });

      const result = await handleBugReportCreate(deps, {
        kind: 'create',
        level: 'standard',
        ...branch.request,
      });

      if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
      const records = recorder.decisions();
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) {
        seen.add(String(record.payload.reason));
        const serialized = `${JSON.stringify(record.payload)} ${record.message}`;
        if (branch.lookupPath !== null) {
          expect(serialized).not.toContain(branch.lookupPath);
          expect(serialized).not.toContain(dirname(branch.lookupPath));
        }
        expect(serialized).not.toContain(dumpName);
        expect(serialized).not.toContain('renderer-crash');
        expect(serialized).not.toContain('.dmp');
        expect(serialized).not.toContain('extra/');
      }
    }
    expect([...seen].sort()).toEqual(
      ['attached', 'declined', 'none-available', 'not-offered', 'staging', 'stage-failed'].sort(),
    );
  });
});

describe('resolveMinidumpIntent', () => {
  const cases: Array<{
    name: string;
    input: Parameters<typeof resolveMinidumpIntent>[0];
    expected: MinidumpIntent;
  }> = [
    {
      name: 'never offered',
      input: { requested: undefined, minidumpPath: '/dumps/a.dmp' },
      expected: { reason: 'not-offered' },
    },
    {
      name: 'offered and unchecked',
      input: { requested: false, minidumpPath: '/dumps/a.dmp' },
      expected: { reason: 'declined' },
    },
    {
      name: 'opted in, nothing the app can prove it owns',
      input: { requested: true, minidumpPath: null },
      expected: { reason: 'none-available' },
    },
    {
      name: 'opted in with a dump on hand',
      input: { requested: true, minidumpPath: '/dumps/a.dmp' },
      expected: { reason: 'staging', zipEntry: 'extra/a.dmp' },
    },
    {
      name: 'opted in, but the dump the invitation was bound to is gone',
      input: {
        requested: true,
        minidumpPath: null,
        unavailableReason: 'bound-dump-missing',
      },
      expected: { reason: 'bound-dump-missing' },
    },
    {
      name: 'declining wins over a bound dump that is gone',
      input: {
        requested: false,
        minidumpPath: null,
        unavailableReason: 'bound-dump-missing',
      },
      expected: { reason: 'declined' },
    },
  ];

  for (const { name, input, expected } of cases) {
    test(name, () => {
      expect(resolveMinidumpIntent(input)).toEqual(expected);
    });
  }
});

describe('resolveMinidumpAttachment', () => {
  const staging = { reason: 'staging', zipEntry: 'extra/a.dmp' } as const;

  test('the entry the dump was staged under is in the inventory', () => {
    expect(resolveMinidumpAttachment(staging, ['sysinfo.json', 'extra/a.dmp'])).toEqual({
      attached: true,
      reason: 'attached',
    });
  });

  test('another extra/ entry is not the dump', () => {
    expect(resolveMinidumpAttachment(staging, ['sysinfo.json', 'extra/screenshot.png'])).toEqual({
      attached: false,
      reason: 'stage-failed',
    });
  });

  test('an empty inventory is a staging failure, not an attach', () => {
    expect(resolveMinidumpAttachment(staging, [])).toEqual({
      attached: false,
      reason: 'stage-failed',
    });
  });
});

describe('handleBugReportCreate — screenshot opt-in', () => {
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('sk-ant-api03-abcdefghijklmnopqrstuvwx'),
    Buffer.from([0x00, 0x1f, 0x8b]),
  ]);

  test('includeScreenshot stages the capture byte-for-byte at extra/screenshot.png', async () => {
    const deps = makeDeps({ screenshotPngBytes: () => pngBytes });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeScreenshot: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/screenshot.png');
    expect(readZipEntryBytes(result.zipPath, 'extra/screenshot.png').equals(pngBytes)).toBe(true);
  });

  test('without the opt-in no screenshot is included even when one was captured', async () => {
    const deps = makeDeps({ screenshotPngBytes: () => pngBytes });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
  });

  test('opting in with no captured screenshot still builds the bundle', async () => {
    const deps = makeDeps({ screenshotPngBytes: () => null });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeScreenshot: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
  });

  test('an opted-in screenshot and crash dump both land under extra/', async () => {
    const dumpPath = join(makeTmpDir(), 'renderer-crash.dmp');
    const dumpBytes = Buffer.from([0x4d, 0x44, 0x4d, 0x50, 0x00, 0xff]);
    writeFileSync(dumpPath, dumpBytes);
    const deps = makeDeps({
      newestMinidumpForReport: () => dumpLookup(dumpPath),
      screenshotPngBytes: () => pngBytes,
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      includeScreenshot: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain('extra/screenshot.png');
    expect(entries).toContain('extra/renderer-crash.dmp');
    expect(readZipEntryBytes(result.zipPath, 'extra/screenshot.png').equals(pngBytes)).toBe(true);
    expect(readZipEntryBytes(result.zipPath, 'extra/renderer-crash.dmp').equals(dumpBytes)).toBe(
      true,
    );
  });

  test('a non-boolean includeScreenshot is refused as invalid-request', async () => {
    const deps = makeDeps({ screenshotPngBytes: () => pngBytes });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeScreenshot: 'yes',
    } as unknown as Parameters<typeof handleBugReportCreate>[1]);

    expect(result).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportCaptureScreenshot', () => {
  function fakeImage(spec: {
    png: Buffer;
    width: number;
    height: number;
    dataUrl?: string;
  }): CapturableImage {
    return {
      toPNG: () => spec.png,
      getSize: () => ({ width: spec.width, height: spec.height }),
      resize: ({ width }) => fakeImage({ ...spec, width, dataUrl: `resized:${width}` }),
      toDataURL: () => spec.dataUrl ?? `full:${spec.width}x${spec.height}`,
    };
  }

  function makeCaptureDeps(overrides: Partial<CaptureScreenshotDeps> = {}): {
    deps: CaptureScreenshotDeps;
    store: Map<number, BugReportScreenshotEntry>;
    registered: Array<() => void>;
    unregistered: Array<() => void>;
  } {
    const store = new Map<number, BugReportScreenshotEntry>();
    const registered: Array<() => void> = [];
    const unregistered: Array<() => void> = [];
    return {
      store,
      registered,
      unregistered,
      deps: {
        store,
        senderId: 7,
        previewWidth: 720,
        capturePage: async () =>
          fakeImage({ png: Buffer.from([1, 2, 3]), width: 1000, height: 800 }),
        registerCleanup: (cb) => registered.push(cb),
        unregisterCleanup: (cb) => unregistered.push(cb),
        ...overrides,
      },
    };
  }

  test('a successful capture stores full-res bytes, registers a reaper, and returns a downscaled preview', async () => {
    const { deps, store, registered } = makeCaptureDeps();

    const result = await handleBugReportCaptureScreenshot(deps);

    expect(result).toEqual({ dataUrl: 'resized:720', width: 1000, height: 800 });
    expect(store.get(7)?.png.equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(registered).toHaveLength(1);
  });

  test('a capture no wider than the preview cap is not resized', async () => {
    const { deps } = makeCaptureDeps({
      capturePage: async () => fakeImage({ png: Buffer.from([9]), width: 640, height: 480 }),
    });

    expect(await handleBugReportCaptureScreenshot(deps)).toEqual({
      dataUrl: 'full:640x480',
      width: 640,
      height: 480,
    });
  });

  test('a zero-byte capture returns null and stores nothing', async () => {
    const { deps, store } = makeCaptureDeps({
      capturePage: async () => fakeImage({ png: Buffer.alloc(0), width: 800, height: 600 }),
    });

    expect(await handleBugReportCaptureScreenshot(deps)).toBeNull();
    expect(store.has(7)).toBe(false);
  });

  test('re-capture on the same window unregisters the prior reaper before registering the next', async () => {
    const { deps, store, registered, unregistered } = makeCaptureDeps();

    await handleBugReportCaptureScreenshot(deps);
    const firstReaper = registered[0];
    await handleBugReportCaptureScreenshot(deps);

    expect(unregistered).toContain(firstReaper);
    expect(registered).toHaveLength(2);
    expect(store.size).toBe(1);
  });

  test('the registered reaper deletes the window entry on window close', async () => {
    const { deps, store, registered } = makeCaptureDeps();

    await handleBugReportCaptureScreenshot(deps);
    expect(store.has(7)).toBe(true);
    registered[0]?.();
    expect(store.has(7)).toBe(false);
  });

  test('a capturePage rejection resolves to null, is logged, and never throws', async () => {
    const warnings: Array<{ payload: Record<string, unknown>; message: string }> = [];
    const { deps, store } = makeCaptureDeps({
      capturePage: async () => {
        throw new Error('offscreen surface');
      },
      logger: {
        info: () => {},
        warn: (payload, message) => {
          warnings.push({ payload, message });
        },
      },
    });

    expect(await handleBugReportCaptureScreenshot(deps)).toBeNull();
    expect(store.has(7)).toBe(false);
    expect(warnings).toHaveLength(1);
    expect((warnings[0]?.payload.err as Error | undefined)?.message).toContain('offscreen surface');
  });
});

describe('handleBugReportCreate — failure modes', () => {
  test('an unwritable destination maps to a discriminated error instead of throwing', async () => {
    const blockerFile = join(makeTmpDir(), 'not-a-dir');
    writeFileSync(blockerFile, 'occupied\n');
    const deps = makeDeps({ outputPath: join(blockerFile, 'report.zip') });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.length).toBeGreaterThan(0);
  });

  test('a malformed renderer payload is refused as invalid-request', async () => {
    const deps = makeDeps();

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'verbose',
    } as unknown as Parameters<typeof handleBugReportCreate>[1]);

    expect(result).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportCrashAck', () => {
  function makeCrashDetectionRig() {
    const dir = makeTmpDir('ok-bugreport-crashack-');
    let clockMs = Date.parse('2026-07-10T00:00:00.000Z');
    const deps = {
      sentinelPath: join(dir, 'sentinel.json'),
      mainExitPath: join(dir, 'main-exit.json'),
      ackStorePath: join(dir, 'crash-acks.json'),
      crashDumpsDir: join(dir, 'dumps'),
      appBundleRoot: join(dir, 'OpenKnowledge.app'),
      emit: () => true,
      now: () => {
        clockMs += 10_000;
        return new Date(clockMs);
      },
      currentBootSessionUuid: () => 'boot-epoch-test',
      mainThreadWatchdog: {
        readPrevious: () => ({ kind: 'absent' }) as const,
        readPreviousStall: () => ({ kind: 'absent' }) as const,
        start: () => ({ stop: () => {} }),
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const seedMinidump = (relPath: string): void => {
      const dumpPath = join(deps.crashDumpsDir, relPath);
      mkdirSync(dirname(dumpPath), { recursive: true });
      writeFileSync(dumpPath, 'minidump-bytes');
      clockMs += 10_000;
      const at = new Date(clockMs);
      utimesSync(dumpPath, at, at);
    };
    return { deps, seedMinidump };
  }

  test('a crash-ack round-trip retires the crash event across restarts', () => {
    const { deps, seedMinidump } = makeCrashDetectionRig();

    const sessionA = createCrashDetection(deps);
    expect(sessionA.detectBootCrash()).toBeNull();
    sessionA.markCleanQuit();

    seedMinidump('pending/native.dmp');

    const sessionB = createCrashDetection(deps);
    const invited = sessionB.detectBootCrash();
    if (!invited) throw new Error('expected a boot invitation for the fresh minidump');
    sessionB.markCleanQuit();

    const sessionC = createCrashDetection(deps);
    expect(sessionC.detectBootCrash()?.eventId).toBe(invited.eventId);

    const ackResult = handleBugReportCrashAck(
      { ackCrashEvent: (eventId) => sessionC.ack(eventId) },
      { kind: 'crash-ack', eventId: invited.eventId },
    );
    expect(ackResult).toEqual({ ok: true });
    sessionC.markCleanQuit();

    const sessionD = createCrashDetection(deps);
    expect(sessionD.detectBootCrash()).toBeNull();
  });

  test('a malformed renderer payload is refused and never touches the acknowledgment store', () => {
    const acked: string[] = [];
    const deps = { ackCrashEvent: (eventId: string) => acked.push(eventId) };
    const malformed = [
      { kind: 'crash-ack' },
      { kind: 'crash-ack', eventId: '' },
      { kind: 'crash-ack', eventId: 42 },
      { kind: 'crash-ack', eventId: 'x'.repeat(257) },
      { kind: 'ack', eventId: 'crash:render:1:0' },
      null,
    ];

    for (const request of malformed) {
      const result = handleBugReportCrashAck(
        deps,
        request as unknown as Parameters<typeof handleBugReportCrashAck>[1],
      );
      expect(result).toEqual({ ok: false, error: 'invalid-request' });
    }

    expect(acked).toEqual([]);
  });
});

describe('handleBugReportCrashDumpAvailability', () => {
  test('reports available when the ownership walk found a dump this app owns', () => {
    const result = handleBugReportCrashDumpAvailability({
      newestMinidumpForReport: () => ({
        path: '/crash-dumps/pending/a44001a4.dmp',
        foreignSkipped: 0,
        unknownSkipped: 0,
      }),
    });

    expect(result).toEqual({ available: true });
  });

  test('reports unavailable when the walk rejected everything it found', () => {
    const result = handleBugReportCrashDumpAvailability({
      newestMinidumpForReport: () => ({ path: null, foreignSkipped: 3, unknownSkipped: 1 }),
    });

    expect(result).toEqual({ available: false });
  });

  test('reports unavailable rather than throwing when no lookup is wired', () => {
    expect(handleBugReportCrashDumpAvailability({})).toEqual({ available: false });
  });

  test('a lookup that throws loses the option, not the report, and says so', () => {
    const warnings: Record<string, unknown>[] = [];
    const result = handleBugReportCrashDumpAvailability({
      newestMinidumpForReport: () => {
        throw new Error('crash-dumps dir is unreadable');
      },
      logger: {
        info: () => {},
        warn: (payload: Record<string, unknown>) => {
          warnings.push(payload);
        },
      } as unknown as Parameters<typeof handleBugReportCrashDumpAvailability>[0]['logger'],
    });

    expect(result).toEqual({ available: false });
    expect(warnings[0]?.event).toBe('bug-report.crash-dump-availability-failed');
  });

  test('a logger that throws cannot fail the probe', () => {
    const result = handleBugReportCrashDumpAvailability({
      newestMinidumpForReport: () => {
        throw new Error('crash-dumps dir is unreadable');
      },
      logger: {
        info: () => {},
        warn: () => {
          throw new Error('logger is down too');
        },
      } as unknown as Parameters<typeof handleBugReportCrashDumpAvailability>[0]['logger'],
    });

    expect(result).toEqual({ available: false });
  });
});

describe('bug-report sidecar wiring — create writes the record, send tracks state', () => {
  const REPORT_ID = '2026-07-15T18-30-00-000Z-bugreport.zip';

  function makeSidecarRig() {
    const dir = makeTmpDir('ok-bugreport-sidecar-wiring-');
    const store = createBugReportSidecarStore({ dir });
    const zipPath = join(dir, REPORT_ID);
    const createDeps: BugReportCreateDeps = {
      projectDir: makeBrainDir(),
      readDiagnosticsRecord: () => DEFAULT_DIAGNOSTICS_RECORD,
      desktopMeta: DESKTOP_META,
      outputPath: zipPath,
      userLogsDir: makeTmpDir(),
      onReportGenerated: store.recordGenerated,
    };
    return { dir, store, zipPath, createDeps };
  }

  test('create persists a generated sidecar next to the zip', async () => {
    const { dir, createDeps, zipPath } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(result.zipPath).toBe(zipPath);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.id).toBe(REPORT_ID);
    expect(sidecar?.state).toBe('generated');
    expect(sidecar?.bundleLevel).toBe('standard');
    expect(sidecar?.zipBytes).toBe(result.zipSizeBytes);
  });

  test('a create with a note persists that note in the sidecar', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: 'The editor froze after I pasted a large table',
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.note).toBe('The editor froze after I pasted a large table');
  });

  test('a multi-line note is persisted whole, matching the copy inside the zip', async () => {
    const { dir, createDeps, zipPath } = makeSidecarRig();
    const note = 'Sync hung on a large repo\n\nSteps:\n1. open the project\n2. wait';

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note,
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.note).toBe(note);
    expect(readZipEntry(zipPath, 'note.txt')).toContain(note);
  });

  test('a create with no note writes a sidecar carrying no note key', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar).not.toBeNull();
    expect(sidecar && 'note' in sidecar).toBe(false);
  });

  test('an empty note is stored as no note rather than an empty one', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: '',
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar).not.toBeNull();
    expect(sidecar && 'note' in sidecar).toBe(false);
  });

  test('a sidecar-persist failure never turns a successful create into a failure', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(
      { ...createDeps, onReportGenerated: () => Promise.reject(new Error('disk full')) },
      { kind: 'create', level: 'standard', note: 'the editor froze' },
    );

    expect(result.ok).toBe(true);
    expect(await readSidecarValue(sidecarPathForId(dir, REPORT_ID))).toBeNull();
  });

  test('a whitespace-only note is stored as no note', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: '   \n\t  ',
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar).not.toBeNull();
    expect(sidecar && 'note' in sidecar).toBe(false);
  });

  test('a note of only control characters is stored as no note', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: '\u0001\u0002\u0007',
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar).not.toBeNull();
    expect(sidecar && 'note' in sidecar).toBe(false);
  });

  test('a note of only invisible characters is stored as no note', async () => {
    const { dir, createDeps } = makeSidecarRig();

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: '\u200B\uFEFF\u202E',
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar).not.toBeNull();
    expect(sidecar && 'note' in sidecar).toBe(false);
  });

  test('a clamp landing on a complete astral pair keeps the pair whole', async () => {
    const { dir, createDeps } = makeSidecarRig();
    const filler = 'x'.repeat(32_768 - '://[REDACTED]@'.length - 2);
    const note = `://a:b@${filler}\u{1F600}${'y'.repeat(7)}`;
    expect(note.length).toBe(32_768);

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note,
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const stored = (await readSidecarValue(sidecarPathForId(dir, REPORT_ID)))?.note;
    expect(stored?.length).toBe(32_768);
    expect(stored?.endsWith('\u{1F600}')).toBe(true);
  });

  test('a secret typed into the note is redacted in the persisted sidecar', async () => {
    const { dir, createDeps } = makeSidecarRig();
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwx';

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note: `auth broke with ${secret} in the header`,
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.note).toBe('auth broke with [REDACTED-ANTHROPIC] in the header');
    const raw = readFileSync(sidecarPathForId(dir, REPORT_ID), 'utf-8');
    expect(raw).not.toContain(secret);
  });

  test('a note that redaction lengthens but keeps under the ceiling is stored in full', async () => {
    const { dir, createDeps } = makeSidecarRig();
    const note = `db at postgres://a:b@localhost timed out`;

    const result = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note,
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);

    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.note).toBe('db at postgres://[REDACTED]@localhost timed out');
    expect(sidecar?.note?.length).toBeGreaterThan(note.length);
  });

  test('a ceiling-length note that redaction lengthens stays sendable on a later retry', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    const filler = 'x'.repeat(32_768 - '://a:b@'.length - 2 - 6);
    const note = `://a:b@${filler}\u{1F600}${'y'.repeat(6)}`;
    expect(note.length).toBe(32_768);

    const created = await handleBugReportCreate(createDeps, {
      kind: 'create',
      level: 'standard',
      note,
    });
    if (!created.ok) throw new Error(`expected ok, got: ${created.error}`);

    const stored = (await readSidecarValue(sidecarPathForId(dir, REPORT_ID)))?.note;
    expect(stored).toBe(`://[REDACTED]@${filler}`);

    const stub = await startIntakeStub();
    const sent = await handleBugReportSend(
      { ...makeSendDeps(stub.url, dir), sidecar: store.sendHooks },
      {
        kind: 'send',
        zipPath,
        metadata: { ...SEND_METADATA, note: stored },
      },
    );

    expect(sent).toEqual({ ok: true, reference: 'OK-1042' });
  });

  test('a successful send flips the sidecar to sent + reference and reclaims the zip', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    const stub = await startIntakeStub();

    const result = await handleBugReportSend(
      { ...makeSendDeps(stub.url, dir), sidecar: store.sendHooks },
      { kind: 'send', zipPath, metadata: SEND_METADATA },
    );

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.state).toBe('sent');
    expect(sidecar?.reference).toBe('OK-1042');
    expect(sidecar?.zipDeleted).toBe(true);
    expect(sidecar?.attempts?.at(-1)).toMatchObject({ transport: 'upload', outcome: 'success' });
    expect(existsSync(zipPath)).toBe(false);
  });

  test('a failed send records upload-failed and keeps the zip for a later retry', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    const stub = await startIntakeStub({ mintStatus: 500 });

    const result = await handleBugReportSend(
      { ...makeSendDeps(stub.url, dir), sidecar: store.sendHooks },
      { kind: 'send', zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.state).toBe('upload-failed');
    expect(sidecar?.lastError?.reason).toContain('mint-rejected');
    expect(existsSync(zipPath)).toBe(true);

    const listed = await store.list();
    if (!listed.ok) throw new Error('expected ok');
    const row = listed.reports.find((r) => r.id === REPORT_ID);
    expect(row?.state).toBe('upload-failed');
    expect(row?.retryable).toBe(true);
  });

  test('a transport failure persists its leg and its errno in the durable ledger', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });

    const result = await handleBugReportSend(
      {
        ...makeSendDeps(REFUSED_LOOPBACK_ORIGIN, dir),
        sidecar: store.sendHooks,
      },
      { kind: 'send', zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    const sidecar = await readSidecarValue(sidecarPathForId(dir, REPORT_ID));
    expect(sidecar?.lastError).toMatchObject({
      reason: 'mint-network-error',
      errorCode: 'ECONNREFUSED',
    });
    expect(sidecar?.attempts?.at(-1)).toMatchObject({
      outcome: 'failed',
      error: 'mint-network-error',
      errorCode: 'ECONNREFUSED',
    });
    expect(JSON.stringify(sidecar)).not.toContain('fetch failed');
  });

  test('a send refused by the in-flight lock never reaches the intake', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    const stub = await startIntakeStub();
    const owner = await store.sendHooks.onSendStart(REPORT_ID);
    expect(owner.proceed).toBe(true);

    const result = await handleBugReportSend(
      { ...makeSendDeps(stub.url, dir), sidecar: store.sendHooks },
      { kind: 'send', zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected refusal');
    expect(result.reason).toBe('send-in-flight');
    expect(stub.requests).toHaveLength(0);
    expect((await readSidecarValue(sidecarPathForId(dir, REPORT_ID)))?.state).toBe('uploading');
    expect((await store.sendHooks.onSendStart(REPORT_ID)).proceed).toBe(false);
  });

  test('a zip inside the reports dir with a non-report basename is refused', async () => {
    const { dir, store, createDeps } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });
    const stub = await startIntakeStub();
    const strayPath = join(dir, 'not-a-report.zip');
    writeFileSync(strayPath, Buffer.alloc(64));

    const result = await handleBugReportSend(
      { ...makeSendDeps(stub.url, dir), sidecar: store.sendHooks },
      { kind: 'send', zipPath: strayPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
  });

  test('the unconfigured (no-intake) send path records email-drafted', async () => {
    const { dir, store, createDeps, zipPath } = makeSidecarRig();
    await handleBugReportCreate(createDeps, { kind: 'create', level: 'standard' });

    const result = await handleBugReportSend(
      { ...makeSendDeps(undefined, dir), sidecar: store.sendHooks },
      { kind: 'send', zipPath, metadata: SEND_METADATA },
    );

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected fallback');
    expect(result.reason).toBe('email-draft');
    expect((await readSidecarValue(sidecarPathForId(dir, REPORT_ID)))?.state).toBe('email-drafted');
  });
});

describe('handleBugReportSend — structured failure diagnostics', () => {
  async function captureIpcErrors(fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
    const lines: Record<string, unknown>[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      try {
        lines.push(JSON.parse(String(args[0])) as Record<string, unknown>);
      } catch {}
    };
    try {
      await fn();
    } finally {
      console.warn = original;
    }
    return lines;
  }

  function dispatchFailure(lines: Record<string, unknown>[]): Record<string, unknown> {
    const line = lines.find(
      (l) => l.channel === 'ok:bug-report:dispatch' && l.handler === 'handleBugReportSend',
    );
    if (line === undefined) throw new Error('no dispatch failure line was logged');
    return line;
  }

  test('an unreachable intake names the step, the errno, and the host', async () => {
    const { deps, zipPath } = makeSendRig(REFUSED_LOOPBACK_ORIGIN);

    const lines = await captureIpcErrors(() =>
      handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA }),
    );

    const details = dispatchFailure(lines).details as Record<string, unknown>;
    expect(details.step).toBe('mint');
    expect(details.host).toBe(new URL(REFUSED_LOOPBACK_ORIGIN).host);
    expect(details.errName).toBe('TypeError');
    expect(details.errCode).toBe('ECONNREFUSED');
  });

  test('a failing upload names the storage host without leaking the signature', async () => {
    const storageOrigin = REFUSED_LOOPBACK_ORIGIN;
    const stub = await startIntakeStub({
      mintBody: {
        uploadUrl: `${storageOrigin}/dest?X-Signature=SUPERSECRETSIG&exp=99`,
        assetUrl: `${REFUSED_LOOPBACK_ORIGIN_ALT}/asset/dest`,
        headers: {},
      },
    });
    const { deps, zipPath } = makeSendRig(stub.url);

    const lines = await captureIpcErrors(() =>
      handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA }),
    );

    const line = dispatchFailure(lines);
    const details = line.details as Record<string, unknown>;
    expect(details.step).toBe('upload');
    expect(details.host).toBe(new URL(storageOrigin).host);
    expect(JSON.stringify(line)).not.toContain('SUPERSECRETSIG');
  });

  test('a rejected mint carries the step and the status it was rejected with', async () => {
    const stub = await startIntakeStub({ mintStatus: 503 });
    const { deps, zipPath } = makeSendRig(stub.url);

    const lines = await captureIpcErrors(() =>
      handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA }),
    );

    const details = dispatchFailure(lines).details as Record<string, unknown>;
    expect(details).toMatchObject({ step: 'mint', status: 503 });
  });

  test('a transport throw names its leg in the reason, not just in the details', async () => {
    const { deps, zipPath } = makeSendRig(REFUSED_LOOPBACK_ORIGIN);

    const lines = await captureIpcErrors(() =>
      handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA }),
    );

    expect(dispatchFailure(lines).reason).toBe('mint-network-error');
  });
});

describe('handleBugReportSend — transport phase spans', () => {
  beforeEach(() => {
    startedSpanNames.length = 0;
    process.env.OTEL_SDK_DISABLED = 'false';
  });

  afterEach(() => {
    process.env.OTEL_SDK_DISABLED = undefined;
  });

  test('a REJECTED mint still records how long the mint took', async () => {
    const stub = await startIntakeStub({ mintStatus: 500 });
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result.ok).toBe(false);
    expect(startedSpanNames).toContain('ok.bug-report.mint');
  });

  test('a successful send records all three transport phases', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    await handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA });

    expect(startedSpanNames).toEqual(
      expect.arrayContaining([
        'ok.bug-report.send',
        'ok.bug-report.mint',
        'ok.bug-report.upload',
        'ok.bug-report.complete',
      ]),
    );
  });
});

describe('handleBugReportCreate — reporter attachments', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02]);

  test('stages each attachment byte-for-byte under extra/attachments/', async () => {
    const deps = makeDeps({});

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      attachments: [
        { contentType: 'image/png', bytes: new Uint8Array(PNG) },
        { contentType: 'image/jpeg', bytes: new Uint8Array(JPEG) },
      ],
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const entries = listZipEntries(result.zipPath);
    expect(entries).toContain('extra/attachments/1.png');
    expect(entries).toContain('extra/attachments/2.jpg');
    expect(readZipEntryBytes(result.zipPath, 'extra/attachments/1.png').equals(PNG)).toBe(true);
    expect(readZipEntryBytes(result.zipPath, 'extra/attachments/2.jpg').equals(JPEG)).toBe(true);
  });

  test('hands the staged bytes to the hold keyed by report id', async () => {
    const staged: { reportId: string; attachments: readonly StagedAttachment[] }[] = [];
    const deps = makeDeps({
      onAttachmentsStaged: (reportId, attachments) => staged.push({ reportId, attachments }),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      attachments: [{ contentType: 'image/webp', bytes: new Uint8Array(PNG) }],
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(staged).toHaveLength(1);
    expect(staged[0]?.reportId).toBe(basename(result.zipPath));
    expect(staged[0]?.attachments[0]?.contentType).toBe('image/webp');
    expect(staged[0]?.attachments[0]?.bytes.equals(PNG)).toBe(true);
  });

  test('a request with no attachments stages nothing and never calls the hold', async () => {
    let called = 0;
    const deps = makeDeps({ onAttachmentsStaged: () => (called += 1) });

    const result = await handleBugReportCreate(deps, { kind: 'create', level: 'standard' });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath).some((e) => e.startsWith('extra/'))).toBe(false);
    expect(called).toBe(0);
  });

  test('rejects more than three attachments as an invalid request', async () => {
    const deps = makeDeps({});
    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      attachments: Array.from({ length: 4 }, () => ({
        contentType: 'image/png' as const,
        bytes: new Uint8Array(PNG),
      })),
    });
    expect(result).toEqual({ ok: false, error: 'invalid-request' });
  });

  test('rejects a disallowed content type and an over-cap total', async () => {
    const deps = makeDeps({});
    expect(
      await handleBugReportCreate(deps, {
        kind: 'create',
        level: 'standard',
        attachments: [
          { contentType: 'image/gif' as unknown as 'image/png', bytes: new Uint8Array(PNG) },
        ],
      }),
    ).toEqual({ ok: false, error: 'invalid-request' });

    expect(
      await handleBugReportCreate(deps, {
        kind: 'create',
        level: 'standard',
        attachments: [{ contentType: 'image/png', bytes: new Uint8Array(3 * 1024 * 1024 + 1) }],
      }),
    ).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportSend — reporter attachments and contact email', () => {
  const ATTACHMENT_ONE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
  const ATTACHMENT_TWO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02]);

  function rigWithAttachments(intakeUrl: string, attachments: StagedAttachment[]) {
    const rig = makeSendRig(intakeUrl, SCREENSHOT_PNG);
    return {
      zipPath: rig.zipPath,
      deps: { ...rig.deps, attachmentBytes: () => attachments },
    };
  }

  test('uploads each attachment as its own asset and carries the URLs to completion', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithAttachments(stub.url, [
      { contentType: 'image/png', bytes: ATTACHMENT_ONE },
      { contentType: 'image/jpeg', bytes: ATTACHMENT_TWO },
    ]);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeScreenshot: true,
      includeAttachments: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });

    const mints = stub.requests.filter((r) => r.path === '/api/bug-report');
    expect(mints).toHaveLength(4);
    expect(JSON.parse(mints[2]?.body.toString('utf8') ?? '')).toMatchObject({
      filename: 'attachment-1.png',
      contentType: 'image/png',
      sizeBytes: ATTACHMENT_ONE.byteLength,
    });
    expect(JSON.parse(mints[3]?.body.toString('utf8') ?? '')).toMatchObject({
      filename: 'attachment-2.jpg',
      contentType: 'image/jpeg',
    });

    const complete = stub.requests.at(-1);
    expect(JSON.parse(complete?.body.toString('utf8') ?? '')).toMatchObject({
      attachmentAssetUrls: [
        'https://uploads.example.invalid/asset/dest',
        'https://uploads.example.invalid/asset/dest',
      ],
    });
  });

  test('omits the attachment key entirely when the report carries none', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const body = JSON.parse(stub.requests.at(-1)?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('attachmentAssetUrls' in body).toBe(false);
    expect('screenshotAssetUrl' in body).toBe(false);
    expect(Object.keys(body)).toEqual(['assetUrl', 'metadata']);
  });

  test('does not upload attachments the send request did not consent to', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithAttachments(stub.url, [
      { contentType: 'image/png', bytes: ATTACHMENT_ONE },
    ]);

    await handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA });

    expect(stub.requests.filter((r) => r.path === '/api/bug-report')).toHaveLength(1);
  });

  test('carries the contact email on every mint and on completion', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: { ...SEND_METADATA, email: 'me@example.com' },
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const complete = JSON.parse(stub.requests.at(-1)?.body.toString('utf8') ?? '') as {
      metadata: Record<string, unknown>;
    };
    expect(complete.metadata.email).toBe('me@example.com');
  });

  test('rejects an over-long address as an invalid request', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = makeSendRig(stub.url);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: { ...SEND_METADATA, email: `${'a'.repeat(320)}@example.com` },
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
  });
});

describe('createBugReportMediaHold — attachments', () => {
  test('a screenshot and attachments for one report share a lifetime', () => {
    const hold = createBugReportMediaHold();
    const png = Buffer.from([0x01]);
    const attachments: StagedAttachment[] = [
      { contentType: 'image/png', bytes: Buffer.from([0x02]) },
    ];

    hold.remember('report-a', png, 7);
    hold.rememberAttachments('report-a', attachments, 7);

    expect(hold.read('report-a')).toBe(png);
    expect(hold.readAttachments('report-a')).toEqual(attachments);

    hold.forget('report-a');
    expect(hold.read('report-a')).toBeNull();
    expect(hold.readAttachments('report-a')).toEqual([]);
  });

  test('forgetOwner drops attachments alongside the screenshot', () => {
    const hold = createBugReportMediaHold();
    hold.rememberAttachments(
      'report-b',
      [{ contentType: 'image/webp', bytes: Buffer.from([0x03]) }],
      9,
    );
    hold.forgetOwner(9);
    expect(hold.readAttachments('report-b')).toEqual([]);
  });

  test('eviction keeps the cap across both kinds of held bytes', () => {
    const evicted: string[] = [];
    const hold = createBugReportMediaHold({
      maxReports: 2,
      onEvict: (id) => evicted.push(id),
    });
    hold.remember('r1', Buffer.from([0x01]), 1);
    hold.rememberAttachments('r2', [{ contentType: 'image/png', bytes: Buffer.from([2]) }], 1);
    hold.remember('r3', Buffer.from([0x03]), 1);
    expect(evicted).toEqual(['r1']);
    expect(hold.read('r1')).toBeNull();
  });
});

describe('handleBugReportCreate — on-device diagnostic recording', () => {
  const RECORDING = new TextEncoder().encode(
    JSON.stringify({
      format: 'openknowledge-local-diagnostics',
      version: 1,
      entries: [{ at: 1, kind: 'jump', writer: { method: 'scrollTop', ago: 4 } }],
    }),
  );

  test('a full report carries the recording as extra/local-diagnostics.json', async () => {
    const result = await handleBugReportCreate(makeDeps({}), {
      kind: 'create',
      level: 'full',
      localDiagnostics: RECORDING,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(result.summary.files).toContain('extra/local-diagnostics.json');
    expect(
      readZipEntryBytes(result.zipPath, 'extra/local-diagnostics.json').equals(
        Buffer.from(RECORDING),
      ),
    ).toBe(true);
  });

  test.each([
    ['with a standard report', 'standard', RECORDING],
    ['when empty', 'full', new Uint8Array(0)],
    ['over 12 MiB', 'full', new Uint8Array(12 * 1024 * 1024 + 1)],
    ['when it is not a typed array', 'full', [1, 2, 3]],
  ])('refuses the recording %s', async (_label, level, localDiagnostics) => {
    expect(
      await handleBugReportCreate(makeDeps({}), {
        kind: 'create',
        level: level as 'standard' | 'full',
        localDiagnostics: localDiagnostics as Uint8Array,
      }),
    ).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportCreate — screen recording', () => {
  const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03]);

  test('writes the recording to extra/recording.webm and hands it to the hold', async () => {
    const staged: { reportId: string; recording: StagedRecording }[] = [];
    const deps = makeDeps({
      onRecordingStaged: (reportId, recording) => staged.push({ reportId, recording }),
    });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      recording: { contentType: 'video/webm', bytes: new Uint8Array(WEBM) },
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/recording.webm');
    expect(readZipEntryBytes(result.zipPath, 'extra/recording.webm').equals(WEBM)).toBe(true);
    expect(staged).toHaveLength(1);
    expect(staged[0]?.reportId).toBe(basename(result.zipPath));
    expect(staged[0]?.recording.contentType).toBe('video/webm');
    expect(staged[0]?.recording.bytes.equals(WEBM)).toBe(true);
  });

  test('stores a codec-qualified recording under its base type', async () => {
    const staged: StagedRecording[] = [];
    const deps = makeDeps({ onRecordingStaged: (_id, recording) => staged.push(recording) });

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      recording: {
        contentType: 'video/webm;codecs=vp9' as 'video/webm',
        bytes: new Uint8Array(WEBM),
      },
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/recording.webm');
    expect(staged[0]?.contentType).toBe('video/webm');
  });

  test('writes an mp4 recording under its own extension', async () => {
    const deps = makeDeps({});
    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      recording: { contentType: 'video/mp4', bytes: new Uint8Array(WEBM) },
    });
    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(listZipEntries(result.zipPath)).toContain('extra/recording.mp4');
  });

  test.each([
    ['a non-video type', { contentType: 'image/png', bytes: new Uint8Array(WEBM) }],
    ['an empty recording', { contentType: 'video/webm', bytes: new Uint8Array(0) }],
    [
      'a recording over 16 MiB',
      { contentType: 'video/webm', bytes: new Uint8Array(16 * 1024 * 1024 + 1) },
    ],
    ['bytes that are not a typed array', { contentType: 'video/webm', bytes: [1, 2, 3] }],
  ])('rejects %s as an invalid request', async (_label, recording) => {
    const deps = makeDeps({});
    expect(
      await handleBugReportCreate(deps, {
        kind: 'create',
        level: 'standard',
        recording: recording as unknown as { contentType: 'video/webm'; bytes: Uint8Array },
      }),
    ).toEqual({ ok: false, error: 'invalid-request' });
  });
});

describe('handleBugReportSend — screen recording', () => {
  const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x04, 0x05]);

  function rigWithRecording(intakeUrl: string, recording: StagedRecording | null) {
    const rig = makeSendRig(intakeUrl);
    return { zipPath: rig.zipPath, deps: { ...rig.deps, recordingBytes: () => recording } };
  }

  test('uploads the recording as its own video asset and passes its URL to completion', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithRecording(stub.url, {
      contentType: 'video/webm',
      bytes: WEBM,
    });

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeRecording: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const mints = stub.requests.filter((r) => r.path === '/api/bug-report');
    expect(mints).toHaveLength(2);
    expect(JSON.parse(mints[1]?.body.toString('utf8') ?? '')).toMatchObject({
      filename: 'recording.webm',
      contentType: 'video/webm',
      sizeBytes: WEBM.byteLength,
    });
    const recordingPut = stub.requests.find(
      (r) => r.method === 'PUT' && r.headers['content-type'] === 'video/webm',
    );
    expect(recordingPut?.body.equals(WEBM)).toBe(true);
    expect(JSON.parse(stub.requests.at(-1)?.body.toString('utf8') ?? '')).toMatchObject({
      recordingAssetUrl: 'https://uploads.example.invalid/asset/dest',
    });
  });

  test.each([
    ['the recording mint is refused', { recordingMintStatus: 400 }],
    ['the recording upload is refused', { recordingPutStatus: 503 }],
  ])('still completes the report without a recording URL when %s', async (_label, overrides) => {
    const stub = await startIntakeStub(overrides);
    const { deps, zipPath } = rigWithRecording(stub.url, {
      contentType: 'video/webm',
      bytes: WEBM,
    });

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeRecording: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    const complete = stub.requests.at(-1);
    expect(complete?.path).toBe('/api/bug-report/complete');
    const body = JSON.parse(complete?.body.toString('utf8') ?? '') as Record<string, unknown>;
    expect('recordingAssetUrl' in body).toBe(false);
    expect(body.assetUrl).toBe('https://uploads.example.invalid/asset/dest');
  });

  test('does not upload a held recording the send request did not include', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithRecording(stub.url, {
      contentType: 'video/webm',
      bytes: WEBM,
    });

    await handleBugReportSend(deps, { kind: 'send', zipPath, metadata: SEND_METADATA });

    expect(stub.requests.filter((r) => r.path === '/api/bug-report')).toHaveLength(1);
    const body = JSON.parse(stub.requests.at(-1)?.body.toString('utf8') ?? '') as Record<
      string,
      unknown
    >;
    expect('recordingAssetUrl' in body).toBe(false);
  });

  test('completes without a recording when none is held at send time', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithRecording(stub.url, null);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeRecording: true,
    });

    expect(result).toEqual({ ok: true, reference: 'OK-1042' });
    expect(stub.requests.filter((r) => r.path === '/api/bug-report')).toHaveLength(1);
  });

  test('rejects a non-boolean includeRecording as an invalid request', async () => {
    const stub = await startIntakeStub();
    const { deps, zipPath } = rigWithRecording(stub.url, null);

    const result = await handleBugReportSend(deps, {
      kind: 'send',
      zipPath,
      metadata: SEND_METADATA,
      includeRecording: 'yes' as unknown as boolean,
    });

    expect(result.ok).toBe(false);
    expect(stub.requests).toHaveLength(0);
  });
});

describe('createBugReportMediaHold — recording', () => {
  test('a recording shares the report lifetime with the screenshot and attachments', () => {
    const hold = createBugReportMediaHold();
    const recording: StagedRecording = { contentType: 'video/webm', bytes: Buffer.from([1]) };
    hold.remember('report-a', Buffer.from([0x01]), 7);
    hold.rememberRecording('report-a', recording, 7);

    expect(hold.readRecording('report-a')).toBe(recording);
    expect(hold.read('report-a')).not.toBeNull();

    hold.forget('report-a');
    expect(hold.readRecording('report-a')).toBeNull();
  });

  test('forgetOwner drops the recording', () => {
    const hold = createBugReportMediaHold();
    hold.rememberRecording('report-b', { contentType: 'video/mp4', bytes: Buffer.from([2]) }, 9);
    hold.forgetOwner(9);
    expect(hold.readRecording('report-b')).toBeNull();
  });
});

describe('handleBugReportCreate — the crash dump that armed the invitation', () => {
  const FIRST_DUMP = '4f1b2c3d-0000-4000-8000-00000000000a.dmp';
  const SECOND_DUMP = '4f1b2c3d-0000-4000-8000-00000000000b.dmp';

  function makeBindingRig() {
    const dir = makeTmpDir('ok-bugreport-binding-');
    let clockMs = Date.parse('2026-07-10T00:00:00.000Z');
    const appBundleRoot = join(dir, 'OpenKnowledge.app');
    const mainModule = join(appBundleRoot, 'Contents', 'MacOS', 'OpenKnowledge');
    const detectionDeps = {
      sentinelPath: join(dir, 'sentinel.json'),
      mainExitPath: join(dir, 'main-exit.json'),
      ackStorePath: join(dir, 'crash-acks.json'),
      crashDumpsDir: join(dir, 'dumps'),
      appBundleRoot,
      appVersion: '0.9.9',
      processId: 4242,
      platform: 'darwin' as const,
      emit: () => true,
      now: () => {
        clockMs += 10_000;
        return new Date(clockMs);
      },
      currentBootSessionUuid: () => 'boot-epoch-test',
      mainThreadWatchdog: {
        readPrevious: () => ({ kind: 'absent' }) as const,
        readPreviousStall: () => ({ kind: 'absent' }) as const,
        start: () => ({ stop: () => {} }),
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    const crashDump = (stamp: number) =>
      buildMinidump([mainModule], { exceptionCode: 0xc000_0005, timeDateStamp: stamp });
    const seed = (relPath: string, bytes: Buffer): string => {
      const dumpPath = join(detectionDeps.crashDumpsDir, relPath);
      mkdirSync(dirname(dumpPath), { recursive: true });
      writeFileSync(dumpPath, bytes);
      clockMs += 10_000;
      const at = new Date(clockMs);
      utimesSync(dumpPath, at, at);
      return dumpPath;
    };
    const reportDeps = (
      detection: ReturnType<typeof createCrashDetection>,
      logger: BugReportCreateDeps['logger'],
    ) =>
      makeDeps({
        newestMinidumpForReport: () => detection.newestMinidumpForReport(),
        minidumpForCrashEvent: (eventId) => detection.minidumpForCrashEvent(eventId),
        logger,
      });
    return {
      detectionDeps,
      crashDump,
      foreignDump: buildMinidump(['/Applications/LibreOffice.app/Contents/MacOS/soffice']),
      snapshotDump: buildMinidump([mainModule], { exceptionCode: 0x4350_7378 }),
      seed,
      reportDeps,
    };
  }

  function crashedSessionThenReboot(rig: ReturnType<typeof makeBindingRig>, firstBytes: Buffer) {
    createCrashDetection(rig.detectionDeps).detectBootCrash();
    const firstPath = rig.seed(`pending/${FIRST_DUMP}`, firstBytes);
    const session = createCrashDetection(rig.detectionDeps);
    const invite = session.detectBootCrash();
    if (invite === null) throw new Error('expected a boot invitation for the crashed session');
    expect(invite.minidumpAvailable).toBe(true);
    return { session, invite, firstPath };
  }

  function extraEntries(zipPath: string): string[] {
    return listZipEntries(zipPath).filter((e) => e.startsWith('extra/'));
  }

  test('a report for the first crash attaches its dump even after a second crash wrote a newer one', async () => {
    const rig = makeBindingRig();
    const firstBytes = rig.crashDump(1);
    const { session, invite } = crashedSessionThenReboot(rig, firstBytes);
    rig.seed(`pending/${SECOND_DUMP}`, rig.crashDump(2));
    session.handleRenderProcessGone({ reason: 'crashed' });
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([`extra/${FIRST_DUMP}`]);
    expect(readZipEntryBytes(result.zipPath, `extra/${FIRST_DUMP}`).equals(firstBytes)).toBe(true);
    expect(recorder.intent()?.payload).toMatchObject({
      reason: 'staging',
      dumpSelection: 'crash-event',
      crashEventId: invite.eventId,
    });
    expect(recorder.outcome()?.payload).toMatchObject({ attached: true, reason: 'attached' });
  });

  test('later foreign and snapshot dumps, and Crashpad filing the dump away, change nothing', async () => {
    const rig = makeBindingRig();
    const firstBytes = rig.crashDump(1);
    const { session, invite, firstPath } = crashedSessionThenReboot(rig, firstBytes);
    rig.seed('pending/soffice.dmp', rig.foreignDump);
    rig.seed('pending/snapshot.dmp', rig.snapshotDump);
    const filedPath = join(dirname(dirname(firstPath)), 'completed', FIRST_DUMP);
    mkdirSync(dirname(filedPath), { recursive: true });
    renameSync(firstPath, filedPath);

    const result = await handleBugReportCreate(rig.reportDeps(session, undefined), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([`extra/${FIRST_DUMP}`]);
    expect(readZipEntryBytes(result.zipPath, `extra/${FIRST_DUMP}`).equals(firstBytes)).toBe(true);
  });

  test('a bound dump Crashpad rotated away is omitted with its reason, never swapped for a newer one', async () => {
    const rig = makeBindingRig();
    const { session, invite, firstPath } = crashedSessionThenReboot(rig, rig.crashDump(1));
    rig.seed(`pending/${SECOND_DUMP}`, rig.crashDump(2));
    rmSync(firstPath);
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([]);
    const intent = recorder.intent();
    expect(intent?.level).toBe('warn');
    expect(intent?.payload).toMatchObject({
      requested: true,
      minidumpAvailable: false,
      reason: 'bound-dump-missing',
      dumpSelection: 'crash-event',
      crashEventId: invite.eventId,
    });
    expect(recorder.outcome()).toBeUndefined();
    const serialized = `${JSON.stringify(intent?.payload)} ${intent?.message}`;
    expect(serialized).not.toContain(FIRST_DUMP);
    expect(serialized).not.toContain(SECOND_DUMP);
  });

  test('a bound dump that can no longer be read is omitted as unreadable, not as foreign', async () => {
    const rig = makeBindingRig();
    const firstBytes = rig.crashDump(1);
    const { session, invite, firstPath } = crashedSessionThenReboot(rig, firstBytes);
    const { mtime } = statSync(firstPath);
    writeFileSync(firstPath, Buffer.alloc(firstBytes.length, 0x41));
    utimesSync(firstPath, mtime, mtime);
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([]);
    const intent = recorder.intent();
    expect(intent?.level).toBe('warn');
    expect(intent?.payload).toMatchObject({
      requested: true,
      minidumpAvailable: false,
      reason: 'bound-dump-unreadable',
      dumpSelection: 'crash-event',
      crashEventId: invite.eventId,
    });
    expect(intent?.payload).not.toHaveProperty('foreignDumpsIgnored');
    expect(intent?.payload).not.toHaveProperty('unreadableDumpsSkipped');
  });

  test('the omission reason is inside the bundle it explains', async () => {
    const rig = makeBindingRig();
    const { session, invite, firstPath } = crashedSessionThenReboot(rig, rig.crashDump(1));
    rmSync(firstPath);
    const userLogsDir = makeTmpDir();
    const logPath = join(userLogsDir, 'desktop.2026-01-01.log');
    const write = (level: 'info' | 'warn') => (payload: object, message: string) => {
      appendFileSync(logPath, `${JSON.stringify({ level, ...payload, msg: message })}\n`);
    };
    const deps = {
      ...rig.reportDeps(session, { info: write('info'), warn: write('warn') }),
      userLogsDir,
    };

    const result = await handleBugReportCreate(deps, {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    const decisions = readZipEntry(result.zipPath, 'logs/desktop.2026-01-01.log')
      .split('\n')
      .filter((l) => l.includes('bug-report.minidump-decision'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(decisions).toEqual([
      expect.objectContaining({ phase: 'intent', reason: 'bound-dump-missing', level: 'warn' }),
    ]);
  });

  test('a clean quit arms nothing, and a report naming an unknown crash attaches nothing', async () => {
    const rig = makeBindingRig();
    const sessionA = createCrashDetection(rig.detectionDeps);
    sessionA.detectBootCrash();
    sessionA.markCleanQuit();
    const session = createCrashDetection(rig.detectionDeps);
    expect(session.detectBootCrash()).toBeNull();
    rig.seed(`pending/${SECOND_DUMP}`, rig.crashDump(2));
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: 'boot:dump:1751871600000',
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([]);
    expect(recorder.intent()?.payload.reason).toBe('invitation-unbound');
  });

  test('a report the user opened themselves still takes the newest dump this app owns', async () => {
    const rig = makeBindingRig();
    const { session } = crashedSessionThenReboot(rig, rig.crashDump(1));
    const secondBytes = rig.crashDump(2);
    rig.seed(`pending/${SECOND_DUMP}`, secondBytes);
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([`extra/${SECOND_DUMP}`]);
    expect(readZipEntryBytes(result.zipPath, `extra/${SECOND_DUMP}`).equals(secondBytes)).toBe(
      true,
    );
    expect(recorder.intent()?.payload).toMatchObject({ dumpSelection: 'newest' });
  });

  test('a recovery with no dump offers none, and a dump written afterwards is not attached', async () => {
    const rig = makeBindingRig();
    createCrashDetection(rig.detectionDeps).detectBootCrash();
    const session = createCrashDetection(rig.detectionDeps);
    const invite = session.detectBootCrash();
    if (invite === null) throw new Error('expected a dirty-shutdown invitation');
    expect(invite.minidumpAvailable).toBe(false);
    rig.seed(`pending/${SECOND_DUMP}`, rig.crashDump(2));
    const recorder = makeLogRecorder();

    const result = await handleBugReportCreate(rig.reportDeps(session, recorder.logger), {
      kind: 'create',
      level: 'standard',
      includeCrashDump: true,
      crashEventId: invite.eventId,
    });

    if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
    expect(extraEntries(result.zipPath)).toEqual([]);
    expect(recorder.intent()?.payload).toMatchObject({
      reason: 'none-available',
      dumpSelection: 'crash-event',
    });
  });

  test('a malformed crash event id is refused as invalid-request', async () => {
    for (const crashEventId of ['', 42, 'x'.repeat(257)]) {
      const result = await handleBugReportCreate(makeDeps(), {
        kind: 'create',
        level: 'standard',
        includeCrashDump: true,
        crashEventId,
      } as unknown as OkBugReportCreateRequest);

      expect(result).toEqual({ ok: false, error: 'invalid-request' });
    }
  });
});
