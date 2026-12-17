import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  ASSET_DELIVERY_HEADER,
  CLIENT_VERSION_HEADER,
  DESKTOP_PRODUCTS,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import {
  INSTANCE_SECRET_HEADER,
  LOCAL_SERVER_RETIRE_PATH,
} from '@inkeep/openknowledge-core/local-api';
import { assetDownloadPath } from '@inkeep/openknowledge-core/public-api/brain-routes';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import {
  CC1_CHANNEL_SERVER_INFO,
  CC1ServerInfoPayloadSchema,
} from '@inkeep/openknowledge-core/schemas/cc1';
import {
  acquireServerAuthority,
  canonicalContentPath,
  getLogger,
  initContent,
  lossCaptureCurrentPath,
  readRetireSecret,
  readServerLock,
  sendServerDiagnostics,
  snapshotServerContentScope,
} from '@inkeep/openknowledge-server';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { parseLossCaptureLines } from '../../server/src/loss-capture.ts';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import {
  holdFirstOpenCheck,
  holdImportCopy,
  nextAdmission,
} from './first-open-window.test-helper.ts';
import {
  arrivals,
  cleanUpImportAgain,
  contentRead,
  failedHost,
  heldAnswers,
  holding,
  hostInFirstOpen,
  nextImportAgain,
  nextOpening,
  notesFolder,
  onDisk,
  retried,
  startedHost,
  v1Create,
} from './import-again.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const provider of providers.splice(0)) provider.destroy();
  await cleanUpImportAgain();
});

function serverInstances(host: LocalFolderHost) {
  const heard: string[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name: SYSTEM_DOC_NAME,
    document: new Y.Doc(),
    onStateless: ({ payload }) => {
      const message = JSON.parse(payload) as { readonly ch?: unknown };
      if (message.ch !== CC1_CHANNEL_SERVER_INFO) return;
      const { serverInstanceId } = CC1ServerInfoPayloadSchema.parse(message);
      if (heard.at(-1) !== serverInstanceId) heard.push(serverInstanceId);
    },
  });
  providers.push(provider);
  const closes: number[] = [];
  provider.on('close', () => closes.push(Date.now()));
  return { heard, closes };
}

function advertised(host: LocalFolderHost) {
  const lock = readServerLock(host.lockDir);
  return { port: lock?.port, url: lock?.url, draining: lock?.draining === true };
}

async function brainCopies(brains: string): Promise<string[]> {
  return (await readdir(brains)).filter((name) => !name.startsWith('.'));
}

test('after a failed check, Import again copies every file again on the same port and under the same brain id, the new copy passes its check, and a write lands', async () => {
  const { folder, projects: brains, host } = await failedHost();
  const { serverInstanceId } = host;
  const failed = host.localBrain.project;
  const configBrain = async () =>
    (
      (await fetch(`${host.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }).then((response) => response.json())) as {
        projectId?: unknown;
      }
    ).projectId;
  expect(await configBrain()).toBe(failed.projectId);
  const next = nextOpening(host);

  expect(await retried(host)).toEqual({ started: true });
  await (await next).opening;

  expect(host.serverInstanceId).not.toBe(serverInstanceId);
  expect(host.localBrain.project.projectId).toBe(failed.projectId);
  expect(host.localBrain.project.generation).not.toBe(failed.generation);
  expect(await configBrain()).toBe(failed.projectId);
  expect(await brainCopies(brains)).toEqual([failed.projectId]);
  const welcome = await contentRead(host, 'welcome.md');
  expect(await welcome.json()).toMatchObject({
    document: { path: 'welcome.md' },
    content: '# Welcome\n',
  });
  const write = await v1Create(host, 'after-import.md', '# After\n');
  expect(write.status, await write.clone().text()).toBe(201);
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'after-import.md')).toBe('# After\n');

  const image = Uint8Array.from(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  const upload = v1UploadAnswer(
    await uploadOverV1(host.url, image, {
      target: {
        kind: 'new',
        name: 'after-import.png',
        parentDocumentPath: 'after-import.md',
        placement: 'parent_dir',
      },
    }),
  );
  expect(upload).toMatchObject({ status: 200, path: 'after-import.png' });
  expect(await readFile(join(folder, 'after-import.png'))).toEqual(Buffer.from(image));
  expect(await readdir(join(brains, failed.projectId, 'local', 'tmp'))).toEqual([]);
});

test('each move of the host between serving, importing again and closing is logged with what moved it', async () => {
  const info = vi.spyOn(getLogger('node-brain-shell'), 'info');
  const transitions = () =>
    info.mock.calls
      .map(([fields]) => fields as unknown as Record<string, unknown>)
      .filter((fields) => fields.event === 'node-project-shell.transition')
      .map(({ trigger, from, to }) => ({ trigger, from, to }));
  const { host } = await failedHost();

  expect(await retried(host)).toEqual({ started: true });
  const heldUntilImported = await fetch(`${host.url}/v1/brains/local/bootstrap`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(heldUntilImported.status).toBe(200);
  await host.close();

  expect(transitions()).toEqual([
    { trigger: 'listening', from: 'booting', to: 'serving' },
    { trigger: 'import-again-requested', from: 'serving', to: 'importing-again' },
    { trigger: 'import-again-finished', from: 'importing-again', to: 'serving' },
    { trigger: 'close-requested', from: 'serving', to: 'closing' },
  ]);
});

test('Import again sent twice at once, or again while its new copy checks, starts one import and answers started each time; once the copy opens it answers not started', async () => {
  const { host } = await failedHost();
  const openings: Promise<void>[] = [];
  host.onImportAgain((event) => {
    if (event.kind === 'opening') openings.push(event.opening);
  });
  const check = holding(holdFirstOpenCheck());

  expect(await Promise.all([retried(host), retried(host)])).toEqual([
    { started: true },
    { started: true },
  ]);
  await check.checking;
  expect(await retried(host)).toEqual({ started: true });
  check.release();
  await expect.poll(() => openings.length).toBe(1);
  await openings[0];
  expect(await retried(host)).toEqual({ started: false });
  expect(openings).toHaveLength(1);
});

test('server.lock names the running server, and does not read as draining, while Import again copies the files and after the new copy opens', async () => {
  const { host } = await failedHost();
  const serving = { port: host.port, url: host.url, draining: false };
  expect(advertised(host)).toEqual(serving);
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);

  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  expect(advertised(host)).toEqual(serving);

  copy.release();
  await (await next).opening;
  expect(advertised(host)).toEqual(serving);
});

test('a write and a read sent while Import again copies the files wait, and the new copy answers them', async () => {
  const { folder, host } = await failedHost();
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;

  const reached = arrivals(host, 2);
  const settled: string[] = [];
  const write = v1Create(host, 'during-copy.md', '# During\n').finally(() => settled.push('write'));
  const read = contentRead(host, 'welcome.md').finally(() => settled.push('read'));
  await reached;
  expect(
    (await fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }))
      .status,
  ).toBe(200);
  expect(settled).toEqual([]);

  copy.release();
  await (await next).opening;
  const written = await write;
  expect(written.status, await written.clone().text()).toBe(201);
  const answered = await read;
  expect(answered.status).toBe(200);
  expect(await answered.json()).toMatchObject({
    document: { path: 'welcome.md' },
    content: '# Welcome\n',
  });
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'during-copy.md')).toBe('# During\n');
});

test('requests held when the server closes while Import again copies the files, and requests sent after it closes, get at once the answers the first open gives requests held when the server closes, and server.lock reads as draining', async () => {
  const windowNotes = await notesFolder();
  const window = await hostInFirstOpen(windowNotes);
  await writeFile(join(windowNotes.folder, 'later.md'), '# Later\n');
  const admission = window.host.runtime.writeAdmission;
  const windowReached = Array.from({ length: 6 }, () => nextAdmission(admission));
  const windowHeld = heldAnswers(window.host);
  await Promise.all(windowReached);
  const windowClosing = window.host.close();
  const windowAnswers = await windowHeld;
  window.check.release();
  await windowClosing;

  const { folder, host } = await failedHost();
  await writeFile(join(folder, 'later.md'), '# Later\n');
  const copy = holding(holdImportCopy());
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const reached = arrivals(host, 6);
  const gapHeld = heldAnswers(host);
  await reached;
  expect(
    (await fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }))
      .status,
  ).toBe(200);
  const closing = host.close();
  const gapAnswers = await gapHeld;
  const afterClose = await heldAnswers(host);
  copy.release();
  await closing;

  expect(gapAnswers).toEqual(windowAnswers);
  expect(afterClose).toEqual(windowAnswers);
  expect(JSON.parse(gapAnswers.move.body)).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The server is shutting down.',
  });
  expect(JSON.parse(gapAnswers.write.body)).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The server is shutting down.',
  });
  expect(readServerLock(host.lockDir)?.draining).toBe(true);
  expect(await onDisk(folder, 'held.md')).toBeUndefined();
});

test('after the server closes while Import again copies the files, starting the folder again copies and checks it again under the same brain id, and a write lands', async () => {
  const { host, ...notes } = await failedHost();
  const { folder, projects: brains } = notes;
  const failed = host.localBrain.project;
  const copy = holding(holdImportCopy());
  const check = holding(holdFirstOpenCheck());
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const closing = host.close();
  copy.release();
  await check.aborted;
  check.release();
  await closing;

  const reopened = await startedHost(notes);
  expect(reopened.opening).toBeDefined();
  await reopened.opening;

  expect(reopened.localBrain.project.projectId).toBe(failed.projectId);
  expect(reopened.localBrain.project.generation).not.toBe(failed.generation);
  expect(await brainCopies(brains)).toEqual([failed.projectId]);
  const write = await v1Create(reopened, 'after-reopen.md', '# After\n');
  expect(write.status, await write.clone().text()).toBe(201);
  expect(await reopened.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'after-reopen.md')).toBe('# After\n');
});

test('a retire request sent while Import again copies the files is accepted at once, and the close it leads to refuses a held write so it never lands', async () => {
  const retired = Promise.withResolvers<void>();
  const { folder, host } = await failedHost({ onRetireRequested: () => retired.resolve() });
  const copy = holding(holdImportCopy());
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const reached = arrivals(host, 1);
  const write = v1Create(host, 'held-page.md', '# Held\n');
  await reached;

  const accepted = await fetch(`${host.url}${LOCAL_SERVER_RETIRE_PATH}`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      [INSTANCE_SECRET_HEADER]: (await readRetireSecret(host.lockDir)) ?? '',
    },
  });
  expect(accepted.status).toBe(200);
  await retired.promise;

  const closing = host.close();
  const refused = await write;
  copy.release();
  await closing;
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'The server is shutting down.',
  });
  expect(await onDisk(folder, 'held-page.md')).toBeUndefined();
});

test('a write whose caller hangs up while Import again copies the files leaves the queue and is never applied', async () => {
  const { folder, host } = await failedHost();
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const connections = () =>
    new Promise<number>((resolve, reject) =>
      host.httpServer.getConnections((error, count) => (error ? reject(error) : resolve(count))),
    );
  const arrived = arrivals(host, 1);
  const caller = new AbortController();
  const write = v1Create(host, 'hung-up.md', '# Gone\n', caller.signal).catch(
    (error: unknown) => error,
  );
  await arrived;
  const whileHeld = await connections();
  caller.abort();
  expect(await write).toMatchObject({ name: 'AbortError' });
  await expect.poll(connections).toBeLessThan(whileHeld);
  const keptArrived = arrivals(host, 1);
  const kept = v1Create(host, 'kept.md', '# Kept\n');
  await keptArrived;
  const logged = vi.spyOn(getLogger('node-brain-shell'), 'info');

  copy.release();
  await (await next).opening;
  expect((await kept).status).toBe(201);
  expect(logged).toHaveBeenCalledWith(
    { writes: 1, reads: 0 },
    'Requests held while the brain was imported again went to the new copy',
  );
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'kept.md')).toBe('# Kept\n');
  expect(await onDisk(folder, 'hung-up.md')).toBeUndefined();
});

test('a client connected to the failed copy is disconnected when Import again starts, is refused while the files are copied, and reconnects to the new copy', async () => {
  const { host } = await failedHost();
  const failedInstance = host.serverInstanceId;
  const client = serverInstances(host);
  await expect.poll(() => client.heard, { timeout: 10_000 }).toEqual([failedInstance]);
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);

  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  await expect.poll(() => client.closes.length, { timeout: 10_000 }).toBeGreaterThan(0);
  const refusedWhileCopying = client.closes.length;
  await expect
    .poll(() => client.closes.length, { timeout: 10_000 })
    .toBeGreaterThan(refusedWhileCopying);
  expect(client.heard).toEqual([failedInstance]);

  copy.release();
  await (await next).opening;
  await expect
    .poll(() => client.heard, { timeout: 30_000 })
    .toEqual([failedInstance, host.serverInstanceId]);
});

test.each(['terminal', 'managed'] as const)(
  'Import again after a second failed check imports once more under the same brain id, and the brain opens with only its last copy kept and no listener left behind (%s)',
  async (launcher) => {
    const notes = await notesFolder();
    const { root, folder, projects: brains } = notes;
    const home = join(root, 'home');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    initContent(folder);
    const state = join(home, DESKTOP_PRODUCTS.cloud.userHomeDirName);
    await mkdir(state, { recursive: true });
    const settingsFile = join(state, 'settings.yml');
    await writeFile(settingsFile, `diagnostics:\n  record: ${launcher === 'terminal'}\n`);
    const managed = launcher === 'managed';
    const published: string[] = [];
    const { host, check: firstCheck } = await hostInFirstOpen(notes, {
      onInitialImportStart: (id) => published.push(id),
      diagnosticsRecord: !managed,
      startedByBackgroundProcess: managed,
      onRetireRequested: () => {
        void host.close();
      },
    });
    const apply = (value: boolean) =>
      sendServerDiagnostics(host.lockDir, value, new AbortController().signal);
    if (managed) expect(await apply(true)).toBe('applied');
    firstCheck.fail('welcome.md');
    await expect(host.opening).rejects.toThrow();
    await writeFile(settingsFile, 'diagnostics:\n  record: false\n');
    const firstFailed = host.localBrain.project;
    const listeners = () => ({
      request: host.httpServer.listenerCount('request'),
      upgrade: host.httpServer.listenerCount('upgrade'),
    });
    const before = listeners();

    const check = holding(holdFirstOpenCheck());
    const failing = nextOpening(host);
    expect(await retried(host)).toEqual({ started: true });
    await check.checking;
    check.fail('welcome.md');
    await expect((await failing).opening).rejects.toThrow();
    const secondFailed = host.localBrain.project;

    const passing = nextOpening(host);
    expect(await retried(host)).toEqual({ started: true });
    await (await passing).opening;
    expect((await contentRead(host, 'welcome.md')).status).toBe(200);
    expect(advertised(host)).toEqual({ port: host.port, url: host.url, draining: false });
    const pending = 'A recovered edit';
    const connection = await host.runtime.hocuspocus.openDirectConnection('welcome.md');
    try {
      const report = (id: string) =>
        host.runtime.deriveLossReporter?.(
          'welcome.md',
          {
            pendingBody: pending,
            baselineBody: '',
            ytextDerivedBody: '',
            rebuiltBody: '',
          },
          id,
        );
      report('recovery-test');
      const file = lossCaptureCurrentPath(folder, home);
      const ids = () =>
        existsSync(file)
          ? parseLossCaptureLines(readFileSync(file, 'utf8'))
              .filter(
                (event) => event.documentPath === 'welcome.md' && event.event === 'detector-trip',
              )
              .map((event) => event.writerId)
          : [];
      await expect.poll(ids).toContain('recovery-test');
      if (managed) {
        expect(await apply(false)).toBe('applied');
        report('loss-while-paused');
        expect(await apply(true)).toBe('applied');
        report('loss-after-resume');
        await expect.poll(ids).toContain('loss-after-resume');
        expect(ids()).toContain('recovery-test');
        expect(ids()).not.toContain('loss-while-paused');
      }
    } finally {
      await connection.disconnect();
    }
    expect(listeners()).toEqual(before);
    expect(await brainCopies(brains)).toEqual([firstFailed.projectId]);
    expect(published).toEqual([firstFailed.projectId]);
    expect(host.localBrain.project.projectId).toBe(firstFailed.projectId);
    expect(
      new Set([firstFailed.generation, secondFailed.generation, host.localBrain.project.generation])
        .size,
    ).toBe(3);
  },
);

test('when another server takes the folder while Import again copies it, the server closes and the Import again opening names that server', async () => {
  const notes = await notesFolder();
  let rival: (() => void) | undefined;
  const { host, check } = await hostInFirstOpen(notes, {
    onCloseStep: (event) => {
      if (event.step !== 'shell.import-again.brain.close' || event.phase !== 'end') return;
      rival = acquireServerAuthority({
        scope: snapshotServerContentScope(notes.folder),
        projectDir: canonicalContentPath(notes.root),
        serverInstanceId: 'rival-server',
        registryPath: notes.registryPath,
      }).release;
    },
  });
  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();
  try {
    const next = nextImportAgain(host);
    expect(await retried(host)).toEqual({ started: true });
    const event = await next;
    expect(rival).toBeTypeOf('function');
    expect(event.kind).toBe('failed');
    expect(event.kind === 'failed' ? event.error : undefined).toMatchObject({
      name: 'ServerAuthorityCollisionError',
      existing: { serverInstanceId: 'rival-server', projectDir: canonicalContentPath(notes.root) },
    });
    await expect(
      fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }),
    ).rejects.toThrow();
  } finally {
    rival?.();
  }
});

test('a new copy whose check crashes rather than finding a mismatch closes the server, and the Import again opening reports the crash', async () => {
  const { host } = await failedHost();
  const check = holding(holdFirstOpenCheck());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await check.checking;

  check.crash(new Error('disk went away'));
  await expect((await next).opening).rejects.toThrow('disk went away');
  await expect(
    fetch(`${host.url}/healthz`, { headers: { 'openknowledge-connection-type': 'cli' } }),
  ).rejects.toThrow();
});

const DOWNLOAD_ASSET_ID = resourceIdFromUuid('asset', '6f1c2b1e-4c3d-4a5b-8c7d-9e0f1a2b3c4d');

const DOWNLOAD_PREFLIGHTED = [
  { path: '/v1/brains/local/assets/download', method: 'GET' },
  { path: `/v1/brains/local/assets/${DOWNLOAD_ASSET_ID}/download`, method: 'GET' },
  {
    path: `/v1/brains/local/assets/${DOWNLOAD_ASSET_ID}/versions/aver_1/download`,
    method: 'GET',
  },
] as const;

const PREFLIGHTED = [
  { path: '/', method: 'POST' },
  { path: '/api/create-page', method: 'POST' },
  { path: '/api/documents', method: 'GET' },
  ...DOWNLOAD_PREFLIGHTED,
  { path: '/v1/brains/local/uploads', method: 'POST' },
  { path: '/brain-mcp', method: 'POST' },
  { path: '/v1/brains/local/documents/content/write', method: 'POST' },
  { path: '/v1/brains/local/config', method: 'PATCH' },
  { path: '/v1/local/brain-open/retry', method: 'POST' },
  { path: '/v1/openapi.json', method: 'GET' },
  { path: '/v1/no-such-route', method: 'POST' },
] as const;

const APP_ORIGIN_PREFLIGHTED = [
  ...DOWNLOAD_PREFLIGHTED,
  { path: '/v1/brains/local/uploads', method: 'POST' },
  { path: '/v1/brains/local/uploads/upl_00000000000000000000000000/parts/1', method: 'PUT' },
  { path: '/v1/brains/local/bootstrap', method: 'GET' },
  { path: '/v1/brains/local/documents/content/write', method: 'POST' },
] as const;

const REFUSED_INGRESS: readonly Readonly<Record<string, string>>[] = [
  { host: 'evil.example' },
  { 'x-forwarded-for': '203.0.113.7' },
];

function preflight(
  host: LocalFolderHost,
  path: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ status: number | undefined; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: '127.0.0.1', port: host.port, path, method: 'OPTIONS', headers },
      (answered) => {
        answered.resume();
        answered.once('end', () =>
          resolve({
            status: answered.statusCode,
            headers: Object.fromEntries(
              Object.entries(answered.headers).filter(
                ([name]) =>
                  name.startsWith('access-control-') ||
                  name === 'allow' ||
                  (name === 'content-type' && path.includes('/assets/')),
              ),
            ),
          }),
        );
      },
    );
    sent.once('error', reject);
    sent.end();
  });
}

async function preflights(host: LocalFolderHost) {
  const asked = (
    origin: string,
    method: string,
    ingress: Readonly<Record<string, string>> = {},
  ) => ({
    origin,
    'access-control-request-method': method,
    'access-control-request-headers': 'content-type',
    ...ingress,
  });
  return Promise.all([
    ...[host.url, 'ok-app://localhost', 'file://', 'http://evil.example'].flatMap((origin) =>
      PREFLIGHTED.map(async ({ path, method }) => ({
        origin,
        path,
        ...(await preflight(host, path, asked(origin, method))),
      })),
    ),
    ...REFUSED_INGRESS.flatMap((ingress) =>
      PREFLIGHTED.map(async ({ path, method }) => ({
        ingress,
        path,
        ...(await preflight(host, path, asked(host.url, method, ingress))),
      })),
    ),
  ]);
}

async function appOriginPreflights(host: LocalFolderHost) {
  const requested = [
    'content-type',
    ASSET_DELIVERY_HEADER,
    ...Object.values(CLIENT_VERSION_HEADER),
  ].map((name) => name.toLowerCase());
  return Promise.all(
    APP_ORIGIN_PREFLIGHTED.map(async ({ path, method }) => {
      const answer = await preflight(host, path, {
        origin: 'ok-app://localhost',
        'access-control-request-method': method,
        'access-control-request-headers': requested.join(', '),
      });
      const allowed = String(answer.headers['access-control-allow-headers'] ?? '')
        .split(',')
        .map((name) => name.trim().toLowerCase());
      return {
        path,
        status: answer.status,
        grantedTo: answer.headers['access-control-allow-origin'],
        refusedHeaders: requested.filter((name) => !allowed.includes(name)),
      };
    }),
  );
}

test('a CORS preflight sent while Import again copies the files is answered at once, as it is before the import, while a write sent before it still waits', async () => {
  const { folder, host } = await failedHost();
  const steady = await preflights(host);
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const reached = arrivals(host, 1);
  const settled: string[] = [];
  const write = v1Create(host, 'after-preflight.md', '# After\n').finally(() =>
    settled.push('write'),
  );
  await reached;

  expect(await preflights(host)).toEqual(steady);
  expect(await appOriginPreflights(host)).toEqual(
    APP_ORIGIN_PREFLIGHTED.map(({ path }) => ({
      path,
      status: 204,
      grantedTo: 'ok-app://localhost',
      refusedHeaders: [],
    })),
  );
  expect(settled).toEqual([]);

  copy.release();
  await (await next).opening;
  expect((await write).status).toBe(201);
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await onDisk(folder, 'after-preflight.md')).toBe('# After\n');
});

test('a file download preflight refused for its Origin while Import again copies the files echoes its request ID and writes one access line under the route template', async () => {
  const { host } = await failedHost();
  const copy = holding(holdImportCopy());
  const next = nextOpening(host);
  expect(await retried(host)).toEqual({ started: true });
  await copy.copying;
  const accessLines: Record<string, unknown>[] = [];
  const previous = setRuntimeLoggerFactory(() => ({
    error: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    info: (data) => {
      if ((data as { event?: unknown }).event === 'api.access')
        accessLines.push(data as Record<string, unknown>);
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });

  const refused = await rawRequest(host.port, '/v1/brains/local/assets/download?path=welcome.md', {
    method: 'OPTIONS',
    headers: {
      origin: 'http://evil.example',
      'access-control-request-method': 'GET',
      'x-request-id': 'download-in-import-again',
    },
  });
  expect(refused.status, refused.body).toBe(403);
  expect(refused.headers['x-request-id']).toBe('download-in-import-again');
  await vi.waitFor(() =>
    expect(accessLines.filter((line) => line.requestId === 'download-in-import-again')).toEqual([
      expect.objectContaining({ method: 'OPTIONS', route: assetDownloadPath('path'), status: 403 }),
    ]),
  );

  copy.release();
  await (await next).opening;
});
