import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SERVER_CRASH_LOG } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { logsCurrentPath, normalizeFsPath } from '@inkeep/openknowledge-server';
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const swapsPages = process.platform === 'darwin';

beforeEach(() => {
  vi.stubEnv('LOG_LEVEL', 'info');
  vi.stubEnv('OK_CONSOLE_LEVEL', 'silent');
  trace.disable();
  context.disable();
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  exporter.reset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(
  options: { readonly onRetireRequested?: () => void; readonly port?: number } = {},
): Promise<{ readonly folder: string; readonly home: string; readonly host: LocalFolderHost }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-telemetry-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
    ...options,
  });
  hosts.push(host);
  return { folder, home: join(root, 'home'), host };
}

function emitCrashMonitor(error: Error): void {
  (process as unknown as NodeJS.EventEmitter).emit(
    'uncaughtExceptionMonitor',
    error,
    'uncaughtException',
  );
}

test('the boot is one ok.boot span that joins the launcher trace from OK_STARTUP_TRACEPARENT', async () => {
  const parentTraceId = '0af7651916cd43dd8448eb211c80319c';
  vi.stubEnv('OK_STARTUP_TRACEPARENT', `00-${parentTraceId}-b7ad6b7169203331-01`);
  await bootFolder();
  const bootSpans = exporter.getFinishedSpans().filter((span) => span.name === 'ok.boot');
  expect(bootSpans).toHaveLength(1);
  expect(bootSpans[0]?.spanContext().traceId).toBe(parentTraceId);
  expect(bootSpans[0]?.attributes['ok.worktree.kind']).toBe('main');
});

test('a crash while the host runs is recorded in the folder, and not once the host has closed', async () => {
  const { folder, host } = await bootFolder();
  const crashLog = join(brainLockDir(folder), SERVER_CRASH_LOG);
  emitCrashMonitor(new Error('host crashed while serving'));
  expect(JSON.parse(await readFile(crashLog, 'utf8'))).toMatchObject({
    origin: 'uncaughtException',
    error: { message: 'host crashed while serving' },
  });
  await host.close();
  await rm(crashLog);
  emitCrashMonitor(new Error('after close'));
  expect(existsSync(crashLog)).toBe(false);
});

test('a signal shutdown logs its reason and signal to the local sink and leaves no retire receipt', async () => {
  const { folder, home, host } = await bootFolder({ onRetireRequested: () => undefined });
  expect(existsSync(join(host.lockDir, 'retire.secret'))).toBe(true);
  await host.close('external-signal', { signal: 'SIGTERM' });
  const shutdown = (await readFile(logsCurrentPath(folder, home), 'utf8'))
    .split('\n')
    .filter((line) => line.includes('shutdown initiated (external-signal)'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(shutdown).toEqual([
    expect.objectContaining({ reason: 'external-signal', signal: 'SIGTERM' }),
  ]);
  expect(existsSync(join(host.lockDir, 'retire.secret'))).toBe(false);
  expect(existsSync(join(host.lockDir, 'shutdown-receipt.json'))).toBe(false);
});

test('a boot that fails after the brain starts still records its ok.boot span as an error', async () => {
  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  try {
    await expect(bootFolder({ port: address.port })).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    const bootSpans = exporter.getFinishedSpans().filter((span) => span.name === 'ok.boot');
    expect(bootSpans).toHaveLength(1);
    expect(bootSpans[0]?.status.code).toBe(SpanStatusCode.ERROR);
  } finally {
    occupied.close();
  }
});

async function expectReplacedOnDisk(page: string, markdown: string): Promise<void> {
  const path = normalizeFsPath(page);
  const exchanged = () =>
    exporter
      .getFinishedSpans()
      .filter(
        (span) =>
          span.name === 'fs.exchange' &&
          span.attributes['fs.path'] === path &&
          span.attributes['fs.exchanged'] === true,
      );
  const aside = (operation: 'fs.rename' | 'fs.link') => () =>
    exporter
      .getFinishedSpans()
      .filter((span) => span.name === operation && span.attributes['fs.source_path'] === path);
  const movedAside = aside('fs.rename');
  const linkedAside = aside('fs.link');
  const [replaced, unused] = swapsPages
    ? [exchanged, [movedAside, linkedAside]]
    : [linkedAside, [movedAside, exchanged]];
  await vi.waitFor(
    async () => {
      expect(await readFile(page, 'utf8')).toBe(markdown);
      expect(replaced()).toHaveLength(1);
    },
    { timeout: 15_000, interval: 50 },
  );
  for (const spans of unused) expect(spans()).toEqual([]);
}

test.runIf(process.platform !== 'win32')(
  'the folder host replaces a page on disk in one exchange on macOS and with a hard link and one rename on Linux',
  async () => {
    const { folder, host } = await bootFolder();
    await host.opening;
    await host.runtime.application.editDocument({
      kind: 'agent-write-md',
      documentPath: 'welcome.md',
      body: { documentPath: 'welcome.md', markdown: '# Replaced\n', position: 'replace' },
      agent: {
        rawAgentId: undefined,
        suppliedWriterId: undefined,
        displayName: 'Exchange test',
        clientName: undefined,
        clientVersion: undefined,
        label: undefined,
        colorSeed: undefined,
      },
      actor: 'exchange-test',
      summary: { kind: 'value', value: 'Replace the page' },
      attribution: {
        actor: 'exchange-test',
        session: 'exchange-test',
        summary: 'Replace the page',
      },
    });
    expect(await host.settleProjection(10_000)).toBe(true);
    await expectReplacedOnDisk(join(folder, 'welcome.md'), '# Replaced\n');
  },
);
