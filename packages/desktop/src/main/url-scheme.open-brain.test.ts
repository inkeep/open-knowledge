import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buildMenuModel, menuLayout, menuView } from '@inkeep/openknowledge-core/server';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { judgeBrainFile } from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { expect, test } from 'vitest';
import { classifyHandedFile, createAppLinkRouter } from './landing/app-links.ts';
import { landingRig } from './landing/landing.test-helper.ts';
import {
  brainId,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
} from './landing/references.test-helper.ts';
import { registerProtocolHandler } from './url-scheme.ts';

const SCHEME = 'openknowledge-cloud';
const NOTES = resolve(tmpdir(), 'ok-open-projects', 'notes');
const IDEAS = resolve(tmpdir(), 'ok-open-projects', 'ideas');
const KB = cloudBrain(1);

const KB_SHOWN: WindowView = { kind: 'brain', brain: cloudBrainRef(1), name: 'Team KB' };
const NOTES_SHOWN: WindowView = { kind: 'brain', brain: localBrainRef(2), name: 'notes' };

const FOLDER_OWNERS: Readonly<Record<string, FolderOwnerLookup>> = {
  [NOTES]: { kind: 'local-brain', projectId: brainId(2), folder: NOTES, asked: NOTES },
  [IDEAS]: { kind: 'local-brain', projectId: brainId(3), folder: IDEAS, asked: IDEAS },
};

function trayLayout(
  openBrains: readonly string[],
  folders: Parameters<typeof buildMenuModel>[0]['folders'] = new Map(),
) {
  const now = Date.UTC(2026, 9, 15);
  const view = menuView(
    buildMenuModel({
      product: 'OpenKnowledge Cloud',
      activity: { agents: () => [], lastTouched: () => null },
      local: [
        { id: 'notes', name: 'notes', path: NOTES, serving: 'running', selector: null },
        { id: 'ideas', name: 'ideas', path: IDEAS, serving: 'idle', selector: null },
      ],
      cloud: {
        reach: 'online',
        origin: CLOUD_SERVER,
        projects: [{ id: 'kb', name: 'Team KB', backendId: brainId(1), selector: 'acme/kb' }],
      },
      folders,
      openProjects: openBrains,
    }),
    { home: tmpdir(), now, platform: 'darwin', scheme: SCHEME },
  );
  return menuLayout(
    { kind: 'running', view },
    {
      product: view.product,
      platform: 'darwin',
      cloudMcpUrl: null,
      logPath: '',
      now,
    },
  );
}

function openBrainLinks(openBrains: readonly string[]): string[] {
  return trayLayout(openBrains).items.flatMap((item) =>
    item.kind === 'project' && item.action?.kind === 'open-link' ? [item.action.link] : [],
  );
}

function needLinks(): string[] {
  const missing = {
    phase: 'paused' as const,
    pending: 0,
    lastSyncedAt: null,
    pauseReason: 'folder-missing' as const,
  };
  const full = { ...missing, pauseReason: 'disk-full' as const };
  return [missing, full].flatMap((sync) =>
    trayLayout([], new Map([[brainId(1), { folder: NOTES, sync }]])).items.flatMap((item) =>
      item.kind === 'project' && item.problem === true && item.action?.kind === 'open-link'
        ? [item.action.link]
        : [],
    ),
  );
}

function appShowing(views: readonly WindowView[]) {
  const r = landingRig();
  const starts: { window: number; folder: string }[] = [];
  const router = createAppLinkRouter<number>({
    land: (target, landing) => r.core.land(target, landing),
    openNewWindow: () => r.core.openNewWindow(),
    revealApp: () => undefined,
    cloudServer: () => KB.server,
    refuseCloudLink: () => undefined,
    lookupFolderOwner: async (folder) => {
      const owner = FOLDER_OWNERS[folder];
      if (owner === undefined)
        throw new Error(`the folder question was not expected for ${folder}`);
      return owner;
    },
    startBrainByFolder: (window, _brain, folder) => {
      starts.push({ window, folder });
    },
    signedIn: async () => 'signed-in',
    locateSyncedDocument: async () => ({ kind: 'refused', reason: 'not-in-folder' }),
    classifyFile: classifyHandedFile,
    judgeBrainFile,
    refuseFile: () => undefined,
    openLoneFile: async () => ({ kind: 'opened' }),
    openSettings: () => undefined,
    signInAgents: () => true,
    reportBug: () => undefined,
    signIn: () => undefined,
    logger: { warn: () => undefined },
  });
  const routing: Promise<void>[] = [];
  const events = new EventEmitter();
  const control = registerProtocolHandler({
    protocolScheme: SCHEME,
    cloudProjects: true,
    app: {
      on: events.on.bind(events),
      whenReady: () => new Promise<void>(() => undefined),
      isPackaged: true,
      setAsDefaultProtocolClient: () => true,
      removeAsDefaultProtocolClient: () => true,
    },
    routeLink: (link) => {
      routing.push(router.route(link));
    },
    getInitialArgv: () => [],
    platform: 'darwin',
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  control.drainQueuedUrls();
  views.forEach((view, index) => {
    r.core.openNewWindow();
    r.report(index + 1, view);
  });
  const alreadyOpen = r.opened.length;
  return {
    ...r,
    starts,
    openedByClicks: () => r.opened.slice(alreadyOpen).map(({ target }) => target),
    click: async (link: string) => {
      events.emit('open-url', { preventDefault: () => undefined }, link);
      await Promise.all(routing);
    },
  };
}

test('a missing folder or a full disk problem row shows that brain’s folder sync status in the open window', async () => {
  const links = needLinks();
  expect(links).toHaveLength(2);
  const app = appShowing([KB_SHOWN]);
  for (const link of links) await app.click(link);
  expect(app.sent()).toEqual(
    Array.from({ length: 2 }, () => ({
      id: 1,
      target: { kind: 'brain', brain: KB, destination: { kind: 'folder-sync' } },
    })),
  );
  expect(app.openedByClicks()).toEqual([]);
});

test('a missing folder problem row opens the brain first when no window shows it, then shows the folder sync status there', async () => {
  const [link] = needLinks();
  const app = appShowing([]);
  await app.click(String(link));
  expect(app.openedByClicks()).toEqual([
    { kind: 'brain', brain: KB, destination: { kind: 'folder-sync' } },
  ]);
  expect(app.sent()).toEqual([]);
});

test('clicking an open brain in the menu focuses its existing window and opens no second one', async () => {
  const links = openBrainLinks(['kb', 'notes']);
  expect(links).toHaveLength(2);
  const app = appShowing([KB_SHOWN, NOTES_SHOWN]);
  for (const link of links) await app.click(link);
  expect(app.raised).toEqual([1, 2]);
  expect(app.sent()).toEqual([
    { id: 1, target: { kind: 'brain', brain: KB } },
    { id: 2, target: { kind: 'brain', brain: localBrain(2) } },
  ]);
  expect(app.openedByClicks()).toEqual([]);
});

test('the same link opens the brain when its window has closed since the menu was built', async () => {
  const [link] = openBrainLinks(['ideas']);
  const app = appShowing([NOTES_SHOWN]);
  await app.click(String(link));
  expect(app.openedByClicks()).toEqual([{ kind: 'brain', brain: localBrain(3) }]);
  expect(app.starts).toEqual([{ window: 2, folder: IDEAS }]);
  expect(app.sent()).toEqual([]);
});

test.each([
  `${SCHEME}://share?url=https://github.com/example/repository/tree/main`,
  'https://openknowledge.ai/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9pbmtlZXAvb3Blbi1rbm93bGVkZ2UvYmxvYi9tYWluL2RvY3MvZ3VpZGUubWQ',
])('retired repository share link %s opens no brain or clone flow', async (url) => {
  const app = appShowing([]);
  await app.click(url);
  expect(app.openedByClicks()).toEqual([]);
  expect(app.sent()).toEqual([]);
});
