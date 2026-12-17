import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  eventLoopTurnChecks,
  holdNextEventLoopTurn,
  releaseHeldEventLoopTurn,
} from '../../local-brain/src/event-loop-turn-hold.test-helper.ts';
import {
  forgetNativeSubscriptions,
  type NativeSubscriptionDouble,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { documentPathOf } from './files-listing.test-helper.ts';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

type NativeEvent = Parameters<NativeSubscriptionDouble['deliver']>[0][number];

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

vi.mock('../../local-brain/src/event-loop-turn.ts', async (importOriginal) => {
  const { holdableEventLoopTurn } = await import(
    '../../local-brain/src/event-loop-turn-hold.test-helper.ts'
  );
  return holdableEventLoopTurn(
    await importOriginal<typeof import('../../local-brain/src/event-loop-turn.ts')>(),
  );
});

const intake = vi.hoisted(() => ({ decidedPaths: new Set<string>() }));

vi.mock('@inkeep/openknowledge-server/watcher-decisions', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@inkeep/openknowledge-server/watcher-decisions')>();
  return {
    ...actual,
    recordWatcherDecision: (...args: Parameters<typeof actual.recordWatcherDecision>) => {
      intake.decidedPaths.add(args[2]);
      actual.recordWatcherDecision(...args);
    },
  };
});

const BUILD_FOLDERS = 60;
const FILES_PER_BUILD_FOLDER = 50;
const PAGES = ['welcome.md', 'notes/plan.md', 'notes/ideas.md'];
const INTAKE_WAIT_MS = 60_000;

const roots: string[] = [];
const starts: Promise<LocalFolderHost>[] = [];

beforeEach(() => {
  forgetNativeSubscriptions();
  intake.decidedPaths.clear();
});

afterEach(async () => {
  releaseHeldEventLoopTurn();
  for (const start of await Promise.allSettled(starts.splice(0)))
    if (start.status === 'fulfilled') await start.value.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function serveFolderWithIgnoredBuildOutput(): Promise<{
  host: LocalFolderHost;
  folder: string;
  buildOutput: string;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-native-batch-reads-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes-brain');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, '.gitignore'), 'build/\n');
  for (const page of PAGES) {
    await mkdir(dirname(join(folder, page)), { recursive: true });
    await writeFile(join(folder, page), `# ${page}\n`);
  }
  const buildOutput = join(folder, 'build');
  for (let f = 0; f < BUILD_FOLDERS; f++) {
    const sub = join(buildOutput, `chunk-${f}`);
    await mkdir(sub, { recursive: true });
    for (let n = 0; n < FILES_PER_BUILD_FOLDER; n++)
      await writeFile(join(sub, `part-${n}.js`), `export const part = ${n};\n`);
  }
  const starting = startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  starts.push(starting);
  const host = await opened(await starting);
  return { host, folder, buildOutput };
}

function deleteEventsForRemovedTree(buildOutput: string): NativeEvent[] {
  const events: NativeEvent[] = [];
  for (let f = 0; f < BUILD_FOLDERS; f++) {
    const sub = join(buildOutput, `chunk-${f}`);
    for (let n = 0; n < FILES_PER_BUILD_FOLDER; n++)
      events.push({ path: join(sub, `part-${n}.js`), type: 'delete' });
    events.push({ path: sub, type: 'delete' });
  }
  events.push({ path: buildOutput, type: 'delete' });
  return events;
}

async function listedDocuments(response: Response): Promise<string[]> {
  const { items } = FilePageSchema.parse(await response.json());
  return items.flatMap((item) => documentPathOf(item) ?? []);
}

function documentsListing(host: LocalFolderHost): string {
  return `${host.url}/v1/brains/local/files?recursive=true&kind=document&limit=5000`;
}

function takenIn(events: readonly NativeEvent[]): number {
  return events.filter((event) => intake.decidedPaths.has(event.path)).length;
}

test('a document read sent while a large outside delete is being taken in is answered before the whole batch is taken in', async () => {
  const { host, folder, buildOutput } = await serveFolderWithIgnoredBuildOutput();
  expect(eventLoopTurnChecks()).toBeGreaterThan(0);
  const before = await fetch(documentsListing(host), {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(before.status).toBe(200);
  const served = (await listedDocuments(before)).sort();
  expect(served).toEqual(expect.arrayContaining(['notes/ideas', 'notes/plan', 'welcome']));

  await rm(buildOutput, { recursive: true });
  const batch = deleteEventsForRemovedTree(buildOutput);
  const native = nativeSubscriptionOn(folder);

  let takenInWhenAnswered: number | undefined;
  const read = fetch(documentsListing(host), {
    headers: { 'openknowledge-connection-type': 'cli' },
  }).then((response) => {
    takenInWhenAnswered = takenIn(batch);
    releaseHeldEventLoopTurn();
    return response;
  });
  const hold = holdNextEventLoopTurn();
  const delivered = native.deliver(batch);
  const heldAtDelivery = hold.taken();
  const answered = await read;
  await delivered;
  await vi.waitFor(() => expect(takenIn(batch)).toBe(batch.length), {
    timeout: INTAKE_WAIT_MS,
  });

  expect(answered.status).toBe(200);
  expect((await listedDocuments(answered)).sort()).toEqual(served);
  expect(
    takenInWhenAnswered,
    `events of the ${batch.length}-event batch taken in when the read was answered`,
  ).toBeLessThan(batch.length);
  expect(heldAtDelivery, 'the intake took the held turn while the batch was delivered').toBe(true);
});
