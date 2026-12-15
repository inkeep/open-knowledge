import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CreateLocalBrainRequest } from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedBrain } from '@inkeep/openknowledge-server/brain-mcp';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';

let root: string;
let entries: LocalBrainEntry[];

function imported(alias: string): LocalBrainEntry {
  const directory = join(root, alias);
  mkdirSync(directory, { recursive: true });
  return {
    kind: 'imported',
    scope: 'this-device',
    alias,
    projectId: `id-${alias}`,
    directory,
    databasePath: join(directory, 'project.sqlite'),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: join(directory, 'local'),
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-gateway-projects-')));
  entries = [imported('notes'), imported('wiki')];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function gateway(maxViews?: number) {
  const discover = () => entries;
  const local = createLocalBrains({ discover, keepalive: false, log: () => undefined });
  return createGatewayBrains({
    local,
    discover,
    stateRoot: root,
    ...(maxViews !== undefined ? { maxViews } : {}),
  });
}

test('each working directory gets its own default brain from one shared set', async () => {
  const brains = gateway();
  const inNotes = brains.brainsFor({ cwd: join(root, 'notes') });
  const inWiki = brains.brainsFor({ cwd: join(root, 'wiki') });
  const nowhere = brains.brainsFor({});
  expect((await inNotes.current?.())?.name).toBe('notes');
  expect((await inWiki.current?.())?.name).toBe('wiki');
  expect(await nowhere.current?.()).toBeUndefined();
  expect((await nowhere.list({ fresh: false })).map((brain) => brain.name)).toEqual([
    'notes',
    'wiki',
  ]);
});

test('a pinned brain wins over the working directory', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes'), pinned: 'wiki' });
  expect((await view.current?.())?.name).toBe('wiki');
});

test('a brain pinned by id wins over the working directory', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes'), pinnedId: 'id-wiki' });
  expect((await view.current?.())?.name).toBe('wiki');
});

test('one scope reuses its view and another connection gets its own notices', () => {
  const brains = gateway();
  const first = brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'a' });
  expect(brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'a' })).toBe(first);
  expect(brains.brainsFor({ cwd: join(root, 'notes'), connectionId: 'b' })).not.toBe(first);
});

test('views beyond the cap are dropped oldest first and rebuilt on demand', () => {
  const brains = gateway(2);
  const a = brains.brainsFor({ connectionId: 'a' });
  const b = brains.brainsFor({ connectionId: 'b' });
  brains.brainsFor({ connectionId: 'a' });
  brains.brainsFor({ connectionId: 'c' });
  expect(brains.brainsFor({ connectionId: 'a' })).toBe(a);
  expect(brains.brainsFor({ connectionId: 'b' })).not.toBe(b);
});

test('closing a view leaves the shared brains serving other views', async () => {
  const brains = gateway();
  const view = brains.brainsFor({ cwd: join(root, 'notes') }) as { close?(): Promise<void> };
  await view.close?.();
  const other = brains.brainsFor({ cwd: join(root, 'wiki') });
  expect((await other.current?.())?.name).toBe('wiki');
});

test('background gateway views return local brains before Cloud catalog refresh', async () => {
  const localReady = Promise.withResolvers<void>();
  const local = createLocalBrains({
    discover: () => {
      localReady.resolve();
      return entries;
    },
    keepalive: false,
    log: () => undefined,
  });
  const brains = createGatewayBrains({
    local,
    discover: () => {
      localReady.resolve();
      return entries;
    },
    stateRoot: root,
    deferRemoteCatalog: true,
    cloud: {
      owns: () => false,
      list: () => new Promise(() => undefined),
      notice: () => undefined,
      complete: () => false,
      settled: () => undefined,
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      call: async () => undefined,
    },
  });
  try {
    const listing = brains.brainsFor({}).list({ fresh: true });
    await localReady.promise;
    await Promise.resolve();
    expect(await listing).toEqual([
      expect.objectContaining({ name: 'notes' }),
      expect.objectContaining({ name: 'wiki' }),
    ]);
  } finally {
    await brains.close();
  }
});

function cloudCatalog(
  complete: boolean,
  list: (options: { readonly fresh?: boolean }) => readonly FederatedBrain[] = () => [],
) {
  return {
    owns: () => false,
    list: async (options: { readonly fresh?: boolean }) => list(options),
    notice: () => undefined,
    complete: () => complete,
    settled: () => undefined,
    outcomeId: () => 0,
    committed: () => [],
    bound: () => undefined,
    call: async () => undefined,
  };
}

test.each([
  { reason: 'folder-missing', message: 'The folder is missing.' },
  {
    reason: 'converted',
    conversionState: 'converting',
    projectUrl: 'https://cloud.example.test/projects/cloud-notes',
    message: 'The move to Cloud has not finished.',
  },
] as const)(
  'a brain with $reason is only selectable for deletion and still conflicts with a Cloud alias',
  async (unavailable) => {
    entries = [
      {
        kind: 'unavailable',
        ...unavailable,
        projectId: 'id-notes',
        alias: 'notes',
        directory: join(root, 'store'),
      },
    ];
    const discover = () => entries;
    const brains = createGatewayBrains({
      local: createLocalBrains({ discover, aliasOwner: () => 'id-notes' }),
      discover,
      stateRoot: root,
      cloud: cloudCatalog(true, () => [{ id: 'cloud-notes', scope: 'team', name: 'notes' }]),
    });
    try {
      const view = brains.brainsFor({});
      expect(await resolveFederated(view, 'this-device/notes')).toMatchObject({
        ok: false,
        error: { code: 'unknown-brain' },
      });
      expect(await resolveFederated(view, 'notes', { purpose: 'delete' })).toMatchObject({
        ok: false,
        error: { code: 'ambiguous-brain' },
      });
      for (const selector of ['this-device/notes', 'id-notes']) {
        expect(await resolveFederated(view, selector, { purpose: 'delete' })).toMatchObject({
          ok: true,
          project: { id: 'id-notes', scope: 'this-device' },
        });
      }
    } finally {
      await brains.close();
    }
  },
);

function withFormerAlias(complete: boolean, cloud = cloudCatalog(complete)) {
  const discover = () => entries;
  return createGatewayBrains({
    local: createLocalBrains({
      discover,
      keepalive: false,
      log: () => undefined,
      aliasOwner: (alias) => (alias === 'old-wiki' ? 'id-wiki' : undefined),
    }),
    discover,
    stateRoot: root,
    cloud,
  });
}

test('with Cloud signed in, a pinned former alias still leads to its local brain', async () => {
  const brains = withFormerAlias(true);
  try {
    const view = brains.brainsFor({ pinned: 'old-wiki' });
    expect((await view.current?.())?.name).toBe('wiki');
    const resolved = await view.resolve?.('old-wiki');
    expect(resolved?.ok && resolved.project.name).toBe('wiki');
  } finally {
    await brains.close();
  }
});

test('a Cloud brain that took a former local alias since the catalog was last listed wins', async () => {
  const taken: FederatedBrain = { id: 'cloud-old-wiki', scope: 'team', name: 'old-wiki' };
  const brains = withFormerAlias(
    true,
    cloudCatalog(true, ({ fresh }) => (fresh ? [taken] : [])),
  );
  try {
    const resolved = await brains.brainsFor({}).resolve?.('old-wiki');
    expect(resolved?.ok && resolved.project.id).toBe('cloud-old-wiki');
  } finally {
    await brains.close();
  }
});

test('while the Cloud catalog is incomplete, a former alias is not taken as the local brain', async () => {
  const brains = withFormerAlias(false);
  try {
    const view = brains.brainsFor({ pinned: 'old-wiki' });
    expect(await view.current?.()).toBeUndefined();
    expect(view.notices?.().join('\n')).toContain('this-device/wiki');
    const resolved = await view.resolve?.('old-wiki');
    expect(resolved).toMatchObject({ ok: false, error: { code: 'ambiguous-brain' } });
  } finally {
    await brains.close();
  }
});

test("a view hands local brain creates to the host with the caller's working directory", async () => {
  const asked: CreateLocalBrainRequest[] = [];
  const discover = () => entries;
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    createLocalBrain: async (request) => {
      asked.push(request);
      return { kind: 'refused', reason: 'folder-missing', message: 'missing' };
    },
  });
  const inNotes = brains.brainsFor({ cwd: join(root, 'notes') });
  await inNotes.createLocalBrain?.({ source: 'existing', folder: 'sub' });
  await inNotes.createLocalBrain?.({ source: 'new', folder: 'x', cwd: '/elsewhere' });
  await brains.brainsFor({}).createLocalBrain?.({ source: 'new', folder: '/abs' });
  expect(asked).toEqual([
    { source: 'existing', folder: 'sub', cwd: join(root, 'notes') },
    { source: 'new', folder: 'x', cwd: '/elsewhere' },
    { source: 'new', folder: '/abs' },
  ]);
  expect(gateway().brainsFor({}).createLocalBrain).toBeUndefined();
});

test('after a create answers, the working folder is asked about again instead of named as not a brain', async () => {
  const discover = () => entries;
  const cwd = join(root, 'drafts');
  let made = false;
  const brains = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false, log: () => undefined }),
    discover,
    stateRoot: root,
    startingPlace: {
      ask: async (asked) => (made ? { cwd: asked } : { cwd: asked, unimported: asked }),
      generation: () => 'unchanged',
    },
    createLocalBrain: async () => {
      made = true;
      return { kind: 'opening', folder: cwd, message: 'opening' };
    },
  });
  try {
    const view = brains.brainsFor({ cwd });
    await view.current?.();
    expect(view.notices?.().join('\n')).toContain('is not one of your brains yet');
    await view.createLocalBrain?.({ source: 'existing', folder: cwd });
    await view.current?.();
    expect(view.notices?.().join('\n')).not.toContain('is not one of your brains yet');
  } finally {
    await brains.close();
  }
});
