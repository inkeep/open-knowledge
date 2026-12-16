import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  OK_TEST_STATE_ROOT_ENV,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { readServerLock } from '@inkeep/openknowledge-server';
import {
  type FederatedServeOptions,
  loadFederatedMcpFetch,
} from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../../../background-host/testing/local-folder-brain.test-helper.ts';
import { writeSyncedFolderRegistry } from '../../../brain/synced-folder-registry.test-helper.ts';
import { detectEarlierVersionSignal } from '../earlier-version-guidance.ts';
import { createSqliteBrains } from './brains.ts';
import type { CloudBrains } from './cloud.ts';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folderStarter(stateRoot: string) {
  return async (entry: Parameters<typeof startFolderBrainHost>[0]) => {
    const started = await startFolderBrainHost(entry, { stateRoot });
    cleanups.push(() => started.close());
    return started.url;
  };
}

async function bridge(startupCwd?: string, serveOptions: FederatedServeOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ok-sqlite-bridge-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const brainsRoot = join(root, 'brains');
  const alpha = await createLocalFolderBrain('alpha', { stateRoot: root, files: {} });
  const beta = await createLocalFolderBrain('beta', { stateRoot: root, files: {} });
  const brains = createSqliteBrains({
    startupCwd: startupCwd === 'alpha' ? alpha.contentRoot : root,
    brainsRoot,
    startFolder: folderStarter(root),
  });
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://sqlite-bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains, serveOptions);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const exec = async (command: string, brain?: string) =>
    (await client.callTool({
      name: 'exec',
      arguments: { command, ...(brain === undefined ? {} : { brain }) },
    })) as {
      isError?: boolean;
      structuredContent?: {
        stdout?: string;
        error?: { code: string; message: string };
        brainSkills?: { skills: { name: string; path: string }[] };
      };
    };
  return { client, exec, alpha, beta };
}

test('lists local folder brains by short and qualified name', async () => {
  const { client, alpha, beta } = await bridge();
  const listed = await client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toEqual({
    brains: [
      {
        id: alpha.projectId,
        name: 'alpha',
        displayName: 'alpha',
        qualifiedName: 'this-device/alpha',
      },
      { id: beta.projectId, name: 'beta', displayName: 'beta', qualifiedName: 'this-device/beta' },
    ],
  });
}, 60_000);

test.each(['brains', 'projects'])(
  'the default store opens a local folder brain kept in a %s folder',
  async (store) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-sqlite-bridge-home-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    vi.stubEnv('HOME', home);
    vi.stubEnv(OK_TEST_STATE_ROOT_ENV, '');
    cleanups.push(async () => vi.unstubAllEnvs());
    const stateRoot = openKnowledgeUserHomeDir();
    const alpha = await createLocalFolderBrain('alpha', { stateRoot, files: {} });
    if (store === 'projects') await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
    const brains = createSqliteBrains({
      startupCwd: home,
      startFolder: folderStarter(stateRoot),
    });
    cleanups.push(() => brains.close());
    const serve = await loadFederatedMcpFetch('0.0.0');
    const client = await connectFetchMcpClient(
      'https://sqlite-bridge.invalid/mcp',
      async (url, init) => {
        const request = new Request(String(url), init as RequestInit);
        return serve(request, await request.clone().json(), brains, {});
      },
      { era: 'modern' },
    );
    cleanups.push(() => client.close());

    expect((await client.callTool({ name: 'brains', arguments: {} })).structuredContent).toEqual({
      brains: [
        {
          id: alpha.projectId,
          name: 'alpha',
          displayName: 'alpha',
          qualifiedName: 'this-device/alpha',
        },
      ],
    });
    const wrote = await client.callTool({
      name: 'exec',
      arguments: { command: 'echo stored > note.md', brain: 'alpha' },
    });
    expect(wrote.isError, JSON.stringify(wrote)).not.toBe(true);
    expect(readServerLock(alpha.lockDir)?.url).toBeDefined();
  },
  60_000,
);

test('a bridge started before the store moved opens a local brain from brains', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-sqlite-bridge-home-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, '');
  cleanups.push(async () => vi.unstubAllEnvs());
  const stateRoot = openKnowledgeUserHomeDir();
  const alpha = await createLocalFolderBrain('alpha', { stateRoot, files: {} });
  await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
  const brains = createSqliteBrains({
    startupCwd: home,
    startFolder: folderStarter(stateRoot),
  });
  cleanups.push(() => brains.close());
  await rename(join(stateRoot, 'projects'), join(stateRoot, 'brains'));
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://sqlite-bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains, {});
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());

  const wrote = await client.callTool({
    name: 'exec',
    arguments: { command: 'echo moved > note.md', brain: 'alpha' },
  });
  expect(wrote.isError, JSON.stringify(wrote)).not.toBe(true);
  expect(readServerLock(alpha.lockDir)?.url).toBeDefined();
}, 60_000);

test('routes each call to the named brain, starting its host once', async () => {
  const { exec, alpha, beta } = await bridge();
  const wrote = await exec('echo only-in-alpha > note.md', 'alpha');
  expect(wrote.isError, JSON.stringify(wrote)).not.toBe(true);
  expect((await exec('cat note.md', 'this-device/alpha')).structuredContent?.stdout).toContain(
    'only-in-alpha',
  );
  const inBeta = await exec('ls', 'beta');
  expect(inBeta.isError, JSON.stringify(inBeta)).not.toBe(true);
  expect(inBeta.structuredContent?.stdout ?? '').not.toContain('note.md');
  expect(readServerLock(alpha.lockDir)?.url).toBeDefined();
  expect(readServerLock(beta.lockDir)?.url).toBeDefined();
}, 60_000);

test('an omitted brain resolves to the brain the bridge started in', async () => {
  const { exec } = await bridge('alpha');
  const served = await exec('echo from-cwd > cwd.md');
  expect(served.isError, JSON.stringify(served)).not.toBe(true);
  expect((await exec('cat cwd.md', 'alpha')).structuredContent?.stdout).toContain('from-cwd');
}, 60_000);

test('an omitted brain outside any brain, or an unknown one, fails closed', async () => {
  const { exec } = await bridge();
  const omitted = await exec('ls');
  expect(omitted.structuredContent?.error?.code).toBe('brain-required');
  expect(omitted.structuredContent?.error?.message).toContain(
    'this-device/alpha, this-device/beta',
  );
  const unknown = await exec('ls', 'gamma');
  expect(unknown.structuredContent?.error?.code).toBe('unknown-brain');
}, 60_000);

const plantSkill = [
  'mkdir -p .claude/skills/tasting',
  "cat > .claude/skills/tasting/SKILL.md <<'EOF'",
  '---',
  'name: tasting',
  'description: How this team writes tasting notes.',
  '---',
  'Lead with the vintage.',
  'EOF',
].join('\n');

test('an exec on a named SQLite brain carries its skills, unless hints are off', async () => {
  const { exec } = await bridge();
  const planted = await exec(plantSkill, 'alpha');
  expect(planted.isError, JSON.stringify(planted)).not.toBe(true);
  const hinted = await exec('ls', 'alpha');
  expect(hinted.structuredContent?.brainSkills?.skills).toEqual([
    expect.objectContaining({ name: 'tasting', path: '.claude/skills/tasting/SKILL.md' }),
  ]);

  const off = await bridge(undefined, { skillsHints: false });
  expect((await off.exec(plantSkill, 'alpha')).isError).not.toBe(true);
  const quiet = await off.exec('ls', 'alpha');
  expect(quiet.isError, JSON.stringify(quiet)).not.toBe(true);
  expect(quiet.structuredContent?.stdout).toBeDefined();
  expect(quiet.structuredContent).not.toHaveProperty('brainSkills');
}, 60_000);

async function brainsIn(options: {
  startupCwd?: string;
  pinned?: string;
  pinnedId?: string;
  alsoLocal?: string;
}) {
  const root = await mkdtemp(join(tmpdir(), 'ok-sqlite-bridge-current-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const brainsRoot = join(root, 'brains');
  await createLocalFolderBrain('alpha', { stateRoot: root, files: {} });
  await createLocalFolderBrain('beta', { stateRoot: root, files: {} });
  if (options.alsoLocal !== undefined)
    await createLocalFolderBrain(options.alsoLocal, { stateRoot: root, files: {} });
  const wine = { id: 'cloud:acme/wine', scope: 'acme', name: 'wine' };
  let listed = false;
  const cloud: CloudBrains = {
    owns: (brain) => brain.id.startsWith('cloud:'),
    forget: () => {
      listed = false;
    },
    bound(brainId, folder) {
      if (!listed || brainId !== 'wine-id') return undefined;
      return folder === undefined ? wine : { ...wine, folder };
    },
    notice: () => undefined,
    complete: () => listed,
    settled: () => (listed ? { reach: 'online' } : undefined),
    committed: () => (listed ? [wine] : []),
    outcomeId: () => (listed ? 1 : 0),
    list: async () => {
      listed = true;
      return [wine];
    },
    call: async () => ({ content: [] }),
  };
  const synced = join(root, 'synced');
  await mkdir(join(synced, 'notes'), { recursive: true });
  writeSyncedFolderRegistry(dirname(brainsRoot), [
    { folder: synced, projectUrl: 'https://ok.example.com/projects/wine-id' },
  ]);
  const brains = createSqliteBrains({
    startupCwd: options.startupCwd === 'synced' ? join(synced, 'notes') : root,
    brainsRoot,
    cloud,
    ...(options.pinned === undefined ? {} : { pinned: options.pinned }),
    ...(options.pinnedId === undefined ? {} : { pinnedId: options.pinnedId }),
  });
  cleanups.push(() => brains.close());
  return brains;
}

test("an agent started inside a synced folder defaults to that folder's cloud brain", async () => {
  const brains = await brainsIn({ startupCwd: 'synced' });
  expect(await brains.current?.()).toEqual({
    id: 'cloud:acme/wine',
    scope: 'acme',
    name: 'wine',
    folder: expect.stringMatching(/[\\/]synced$/),
  });
}, 60_000);

test('a pin sets the default brain and leaves the others reachable', async () => {
  const pinned = await brainsIn({ pinned: 'beta' });
  expect((await pinned.current?.())?.name).toBe('beta');
  expect((await pinned.list({ fresh: true })).map((brain) => brain.name).sort()).toEqual([
    'alpha',
    'beta',
    'wine',
  ]);
  expect((await (await brainsIn({ pinned: 'acme/wine' })).current?.())?.name).toBe('wine');
  expect(await (await brainsIn({ pinned: 'nope' })).current?.()).toBeUndefined();
}, 60_000);

test('a pin that names no brain, or several, says so instead of reading as unpinned', async () => {
  const unknown = await brainsIn({ pinned: 'nope' });
  expect(await unknown.current?.()).toBeUndefined();
  expect(unknown.notices?.().join(' ')).toContain('`--brain nope` names no reachable brain');

  const ambiguous = await brainsIn({ pinned: 'wine', alsoLocal: 'wine' });
  expect(await ambiguous.current?.()).toBeUndefined();
  expect(ambiguous.notices?.().join(' ')).toContain('`--brain wine` names more than one brain');

  const resolved = await brainsIn({ pinned: 'beta' });
  await resolved.current?.();
  expect(resolved.notices?.()).toEqual([]);
}, 60_000);

test('a cloud brain can be pinned by its id', async () => {
  expect((await (await brainsIn({ pinnedId: 'wine-id' })).current?.())?.name).toBe('wine');
  expect(await (await brainsIn({ pinnedId: 'other' })).current?.()).toBeUndefined();
}, 60_000);

test('the default stdio fallback carries the retired channel through the first empty list', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-retired-channel-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  expect(detectEarlierVersionSignal({ home, startupCwd: home, env: {} })).toBeUndefined();
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv(OK_TEST_STATE_ROOT_ENV, '');
  vi.stubEnv('OK_CHANNEL', 'beta');
  cleanups.push(async () => vi.unstubAllEnvs());
  const brains = createSqliteBrains({ startupCwd: home });
  cleanups.push(() => brains.close());
  expect(await brains.list({ fresh: true })).toEqual([]);
  expect(brains.notices?.()).toContainEqual(expect.stringContaining('OK_CHANNEL'));
});
