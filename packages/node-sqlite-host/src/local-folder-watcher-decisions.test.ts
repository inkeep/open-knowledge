import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  MetricsWatcherRecentSuccessSchema,
  type WatcherDecisionEntryWire,
} from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  getWatcherDecisionRingSnapshot,
  resetWatcherDecisionDiagnostics,
  type WatcherDecisionRecord,
} from '@inkeep/openknowledge-server/watcher-decisions';
import type { FSWatcher } from 'chokidar';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  type NativeSubscriptionDouble,
  nativeSubscriptionOn,
  refuseNativeSubscriptions,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

type NativeEvent = Parameters<NativeSubscriptionDouble['deliver']>[0][number];

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const chokidarWatchers = vi.hoisted(
  () => [] as { readonly folders: readonly string[]; readonly watcher: FSWatcher }[],
);

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (paths, options) => {
    const watcher = new actual.FSWatcher(options);
    chokidarWatchers.push({ folders: [paths].flat(), watcher });
    queueMicrotask(() => watcher.emit('ready'));
    return watcher;
  };
  return { ...actual, watch };
});

type Decision = WatcherDecisionEntryWire;

interface ExpectedDecision {
  readonly decision: WatcherDecisionRecord['decision'];
  readonly event?: string;
  readonly path: string;
}

const RING_TAIL = 12;

const DECISION_WAIT_MS = 10_000;

const roots: string[] = [];
const starts: Promise<LocalFolderHost>[] = [];

beforeEach(() => {
  forgetNativeSubscriptions();
  chokidarWatchers.length = 0;
  resetWatcherDecisionDiagnostics();
});

afterEach(async () => {
  for (const start of await Promise.allSettled(starts.splice(0)))
    if (start.status === 'fulfilled') await start.value.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  resetWatcherDecisionDiagnostics();
});

async function boot(
  watcher: 'native' | 'chokidar' = 'native',
): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-watcher-decisions-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, '.gitignore'), 'ignored.md\n');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  await writeFile(join(folder, 'other.md'), '# Other\n');
  if (watcher === 'chokidar') refuseNativeSubscriptions(folder, 1);
  const starting = startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  starts.push(starting);
  const host = await starting;
  await opened(host);
  return { host, folder };
}

async function decisions(host: LocalFolderHost): Promise<Decision[]> {
  const response = await fetch(`${host.url}/v1/local/metrics/watcher-decisions`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  return MetricsWatcherRecentSuccessSchema.parse(await response.json()).decisions;
}

const shown = (...segments: string[]): string => `...${sep}${segments.join(sep)}`;

function reportOnChokidar(event: 'add' | 'change', path: string): void {
  const covering = chokidarWatchers.filter(({ folders }) =>
    folders.some((folder) => path.startsWith(`${folder}${sep}`)),
  );
  expect(covering, `one chokidar watcher covers ${path}`).toHaveLength(1);
  for (const { watcher } of covering) watcher.emit(event, path);
}

const created = (path: string): NativeEvent => ({ type: 'create', path });
const updated = (path: string): NativeEvent => ({ type: 'update', path });
const deleted = (path: string): NativeEvent => ({ type: 'delete', path });

async function eventuallyRecorded(
  host: LocalFolderHost,
  phase: string,
  expected: ExpectedDecision,
): Promise<Decision> {
  const matches = (entry: Decision) =>
    entry.decision === expected.decision &&
    (expected.event === undefined || entry.event === expected.event) &&
    entry['doc.name'] === expected.path;
  let seen: Decision[] | undefined;
  let readFailure: unknown;
  try {
    return await vi.waitFor(
      async () => {
        try {
          seen = await decisions(host);
          readFailure = undefined;
        } catch (error) {
          readFailure = error;
          throw error;
        }
        const found = seen.find(matches);
        if (found === undefined) throw new Error(`${phase}: still waiting`);
        return found;
      },
      { timeout: DECISION_WAIT_MS, interval: 50 },
    );
  } catch (error) {
    const missed = `${phase}: no watcher decision ${JSON.stringify(expected)} within ${DECISION_WAIT_MS}ms`;
    if (readFailure !== undefined)
      throw new Error(
        `${missed}; the last read of the decision ring failed: ${readFailure instanceof Error ? readFailure.message : String(readFailure)}`,
        { cause: readFailure },
      );
    if (seen === undefined)
      throw new Error(`${missed}; no read of the decision ring finished`, { cause: error });
    const tail = seen
      .slice(-RING_TAIL)
      .map(({ decision, event, 'doc.name': path }) => ({ decision, event, path }));
    throw new Error(
      `${missed}; the ring was read and has no such decision, the last ${tail.length} of ${seen.length} recorded: ${JSON.stringify(tail)}`,
      { cause: error },
    );
  }
}

test('the folder host records the watcher decisions of its Markdown and config lanes', {
  timeout: 30_000,
}, async () => {
  const { host, folder } = await boot();
  const registry = host.localBrain.storage.docRegistry;

  await writeFile(join(folder, 'fresh.md'), '# Fresh\n');
  await nativeSubscriptionOn(folder).deliver([created(join(folder, 'fresh.md'))]);
  await writeFile(join(folder, 'ignored.md'), '# Ignored\n');
  const configPath = join(folder, '.openknowledge', 'config.yml');
  await writeFile(configPath, `${await readFile(configPath, 'utf8')}# changed outside\n`);
  await nativeSubscriptionOn(folder).deliver([
    updated(configPath),
    created(join(folder, 'ignored.md')),
  ]);

  expect(
    await eventuallyRecorded(host, 'the new page', {
      decision: 'dispatched',
      path: shown('notes', 'fresh.md'),
    }),
  ).toMatchObject({ pathRole: 'content-md' });
  await vi.waitFor(() => expect(registry.idForPath(storedDocumentPath('fresh.md'))).toBeDefined(), {
    timeout: 10_000,
  });
  await eventuallyRecorded(host, 'the ignored page', {
    decision: 'drop-filter-excluded',
    path: shown('notes', 'ignored.md'),
  });
  expect(
    await eventuallyRecorded(host, 'the config edit', {
      decision: 'dispatched',
      path: shown('.openknowledge', 'config.yml'),
    }),
  ).toMatchObject({ event: 'config-update', pathRole: 'ok-internal' });

  await host.localBrain.files.reconcile();
  expect(registry.idForPath(storedDocumentPath('ignored.md'))).toBeUndefined();
  expect(
    (await decisions(host)).filter(
      (entry) =>
        entry.decision === 'dispatched' && entry['doc.name'] === shown('notes', 'ignored.md'),
    ),
  ).toEqual([]);
});

test('the folder host records folder, asset and file kinds as the legacy watcher names them', {
  timeout: 30_000,
}, async () => {
  const { host, folder } = await boot();
  const registry = host.localBrain.storage.docRegistry;
  const dispatched = (event: string, ...segments: string[]): ExpectedDecision => ({
    decision: 'dispatched',
    event,
    path: shown(...segments),
  });
  const drafts = join(folder, 'drafts');
  const photo = join(folder, 'photo.png');
  const data = join(folder, 'data.bin');

  await mkdir(drafts);
  await writeFile(photo, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await nativeSubscriptionOn(folder).deliver([created(drafts), created(photo)]);
  await writeFile(data, Buffer.from([0x00, 0x01]));
  await nativeSubscriptionOn(folder).deliver([created(data), updated(photo)]);

  await eventuallyRecorded(host, 'the new folder', dispatched('folder-create', 'notes', 'drafts'));
  await eventuallyRecorded(host, 'the new image', dispatched('asset-create', 'notes', 'photo.png'));
  await eventuallyRecorded(host, 'the new file', dispatched('file-create', 'notes', 'data.bin'));

  await vi.waitFor(
    () => expect(registry.folderGraph().map((entry) => entry.path)).toContain('drafts'),
    { timeout: 10_000 },
  );
  await rmdir(drafts);
  await rm(photo);
  await nativeSubscriptionOn(folder).deliver([deleted(drafts), deleted(photo)]);

  await eventuallyRecorded(
    host,
    'the removed folder',
    dispatched('folder-delete', 'notes', 'drafts'),
  );
  await eventuallyRecorded(
    host,
    'the removed image',
    dispatched('asset-delete', 'notes', 'photo.png'),
  );
});

test('the folder host records its own projection writes as skips and outside edits as dispatches', {
  timeout: 30_000,
}, async () => {
  const { host, folder } = await boot();
  const welcome = shown('notes', 'welcome.md');
  const welcomePath = join(folder, 'welcome.md');
  const about = (decision: string, path: string) => (entry: Decision) =>
    entry.decision === decision && entry['doc.name'] === path;

  await host.runtime.application.editDocument({
    kind: 'agent-write-md',
    docName: 'welcome.md',
    body: {
      docName: 'welcome.md',
      markdown: '# Welcome\n\nWritten through the store.\n',
      position: 'replace',
    },
    agent: {
      rawAgentId: undefined,
      suppliedWriterId: undefined,
      displayName: 'Watcher test',
      clientName: undefined,
      clientVersion: undefined,
      label: undefined,
      colorSeed: undefined,
    },
    actor: 'agent-watcher-test',
    summary: { kind: 'value', value: 'Store write' },
    attribution: { actor: 'agent-watcher-test', session: 'watcher-test', summary: 'Store write' },
  });
  await vi.waitFor(
    async () =>
      expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toContain(
        'Written through the store.',
      ),
    { timeout: 10_000 },
  );
  await nativeSubscriptionOn(folder).deliver([created(welcomePath)]);
  await eventuallyRecorded(host, 'the store write', {
    decision: 'self-write-skip',
    path: welcome,
  });
  await host.localBrain.files.reconcile();
  expect((await decisions(host)).filter(about('dispatched', welcome))).toEqual([]);

  const olderDraft = 'welcome.md.publication-draft.tmp.0f1e2d3c-4b5a-4968-8776-655443322110';
  const draft = '.ok-44bc5613e1b412a3.publication-draft.tmp.0f1e2d3c-4b5a-4968-8776-655443322111';
  for (const name of [olderDraft, draft]) {
    await writeFile(join(folder, name), '# Draft\n');
    await nativeSubscriptionOn(folder).deliver([created(join(folder, name))]);
    await eventuallyRecorded(host, `the publication draft ${name}`, {
      decision: 'self-write-skip',
      path: shown('notes', name),
    });
    await rm(join(folder, name));
  }

  const outsideAt = Date.now();
  await writeFile(welcomePath, '# Welcome\n\nEdited outside.\n');
  await nativeSubscriptionOn(folder).deliver([updated(welcomePath), deleted(join(folder, draft))]);
  await host.localBrain.files.reconcile();
  expect(
    await eventuallyRecorded(host, 'the outside edit', { decision: 'dispatched', path: welcome }),
  ).toMatchObject({
    event: expect.stringMatching(/^(create|update)$/),
  });

  await host.localBrain.files.reconcile();
  const sinceOutsideEdit = (await decisions(host)).filter(
    (entry) => entry['doc.name'] === welcome && Date.parse(entry.decidedAt) >= outsideAt,
  );
  expect(sinceOutsideEdit.map((entry) => entry.decision)).toContain('dispatched');
  expect(sinceOutsideEdit.filter((entry) => entry.decision !== 'dispatched')).toEqual([]);

  const renamed = await fetch(`${host.url}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', fromPath: 'other.md', toPath: 'hello.md' }),
  });
  expect(renamed.status).toBe(200);
  await nativeSubscriptionOn(folder).deliver([
    created(join(folder, 'hello.md')),
    deleted(join(folder, 'other.md')),
  ]);
  await eventuallyRecorded(host, 'the renamed source', {
    decision: 'self-removal-skip',
    path: shown('notes', 'other.md'),
  });
  await eventuallyRecorded(host, 'the renamed target', {
    decision: 'self-write-skip',
    path: shown('notes', 'hello.md'),
  });
  await host.localBrain.files.reconcile();
  const afterRename = await decisions(host);
  expect(
    afterRename.filter((entry) => entry.decision === 'dispatched' && entry.event === 'delete'),
  ).toEqual([]);
  expect(afterRename.filter(about('dispatched', shown('notes', 'hello.md')))).toEqual([]);
  expect(
    afterRename.filter(
      (entry) => entry.decision === 'dispatched' && entry['doc.name'].includes('.tmp.'),
    ),
  ).toEqual([]);
});

test('the folder host records dispatched Markdown changes on its chokidar fallback watcher', {
  timeout: 30_000,
}, async () => {
  const { host, folder } = await boot('chokidar');

  await writeFile(join(folder, 'fresh.md'), '# Fresh\n');
  reportOnChokidar('add', join(folder, 'fresh.md'));

  const dispatched = await eventuallyRecorded(host, 'the new page on chokidar', {
    decision: 'dispatched',
    path: shown('notes', 'fresh.md'),
  });
  expect(dispatched).toMatchObject({ pathRole: 'content-md', event: 'add' });
});

test('closing the folder host clears the watcher decisions it recorded', {
  timeout: 30_000,
}, async () => {
  const { host, folder } = await boot();

  await writeFile(join(folder, 'fresh.md'), '# Fresh\n');
  await nativeSubscriptionOn(folder).deliver([created(join(folder, 'fresh.md'))]);
  await eventuallyRecorded(host, 'the new page', {
    decision: 'dispatched',
    path: shown('notes', 'fresh.md'),
  });
  await host.close();

  expect(getWatcherDecisionRingSnapshot()).toEqual([]);
});
