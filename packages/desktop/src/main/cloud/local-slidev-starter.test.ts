import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { beforeEach, expect, test, vi } from 'vitest';
import type { SlidevProcess } from '../slidev-server.ts';
import type { SlidevToolchainLocation, SlidevToolchainResolver } from './slidev-toolchain.ts';

const spawned = vi.hoisted(() => vi.fn());
vi.mock('../slidev-server.ts', async (original) => ({
  ...(await original<typeof import('../slidev-server.ts')>()),
  realSpawnSlidev: spawned,
  probeSlidevReady: async () => ({ reachable: true, hasVersionMeta: true }),
}));

import { LocalSlidevRefusal } from './local-deck.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';

const listening = (): SlidevProcess => ({
  pid: undefined,
  listenerPort: 54321,
  onDeckCheck: () => () => undefined,
  isAlive: () => true,
  onExit: vi.fn(),
  signal: vi.fn(async () => {}),
});
const exited = (spawnError?: NodeJS.ErrnoException): SlidevProcess => ({
  pid: undefined,
  spawnError,
  onDeckCheck: () => () => undefined,
  isAlive: () => false,
  onExit: (report) => report(spawnError ? null : 1),
  signal: vi.fn(async () => {}),
});
const refused = (): SlidevProcess => {
  let alive = true;
  return {
    pid: undefined,
    deckCheck: { digest: 'a'.repeat(64), admitted: false, sourceIndex: 1 },
    isAlive: () => alive,
    onExit: vi.fn(),
    onDeckCheck: () => () => undefined,
    signal: vi.fn(async () => {
      alive = false;
    }),
  };
};
const location = (id: string): SlidevToolchainLocation => ({
  id,
  payloadRoot: `/toolchains/${id}/payload`,
  runnerScript: `/toolchains/${id}/runner/native-preview.mjs`,
});
const toolchain = (...locations: (SlidevToolchainLocation | null)[]) => {
  const resolve = vi.fn<SlidevToolchainResolver['resolve']>();
  for (const next of locations) resolve.mockResolvedValueOnce(next);
  return { resolve, suspect: vi.fn<SlidevToolchainResolver['suspect']>() };
};

beforeEach(() => {
  spawned.mockReset();
  spawned.mockImplementation(listening);
});

test('packaged macOS compiler runs the resolved runner against the resolved payload under the server helper', async () => {
  const resolved = location('bundled');
  const start = createLocalSlidevStarter({
    toolchain: toolchain(resolved),
    isPackaged: true,
    nodeExecutable: '/Applications/OpenKnowledge.app/Contents/MacOS/OpenKnowledge',
    platform: 'darwin',
  });
  const result = await start('/private/deck.md', '/private', '0'.repeat(64), 'default');
  expect(result.port).toBe(54321);
  expect(spawned.mock.calls[0]?.[0]).toMatchObject({
    nodeExecutable:
      '/Applications/OpenKnowledge.app/Contents/Frameworks/OpenKnowledge Server.app/Contents/MacOS/OpenKnowledge Helper',
    runnerScript: resolved.runnerScript,
    payloadRoot: resolved.payloadRoot,
  });
});

test('resolves the toolchain on every start rather than when the starter is created', async () => {
  const source = toolchain(location('first'), location('second'));
  const start = createLocalSlidevStarter({
    toolchain: source,
    isPackaged: false,
    nodeExecutable: process.execPath,
  });
  expect(source.resolve).not.toHaveBeenCalled();
  await start('/private/a.md', '/private', '0'.repeat(64), 'default');
  await start('/private/b.md', '/private', '1'.repeat(64), 'none');
  expect(source.resolve).toHaveBeenCalledTimes(2);
  expect(spawned.mock.calls.map(([config]) => config.payloadRoot)).toEqual([
    '/toolchains/first/payload',
    '/toolchains/second/payload',
  ]);
});

test('refuses with the toolchain diagnostic and spawns nothing when no toolchain resolves', async () => {
  const start = createLocalSlidevStarter({
    toolchain: toolchain(null),
    isPackaged: true,
    nodeExecutable: process.execPath,
  });
  const refused = start('/private/deck.md', '/private', '0'.repeat(64), 'default');
  await expect(refused).rejects.toBeInstanceOf(SlidePreviewError);
  await expect(refused).rejects.toMatchObject({
    diagnostic: { code: 'toolchain' },
    retryable: false,
  });
  expect(spawned).not.toHaveBeenCalled();
});

test('reports an early compiler exit to the toolchain it started from, and no other start failure', async () => {
  const resolved = location('bundled');
  const source = toolchain(resolved, resolved);
  const start = createLocalSlidevStarter({
    toolchain: source,
    isPackaged: false,
    nodeExecutable: process.execPath,
  });
  spawned.mockImplementationOnce(() =>
    exited(Object.assign(new Error('spawn failed'), { code: 'ENOENT' })),
  );
  await expect(
    start('/private/deck.md', '/private', '0'.repeat(64), 'default'),
  ).rejects.toMatchObject({ reason: 'spawn-error' });
  expect(source.suspect).not.toHaveBeenCalled();
  spawned.mockImplementationOnce(() => exited());
  await expect(
    start('/private/deck.md', '/private', '0'.repeat(64), 'default'),
  ).rejects.toMatchObject({ reason: 'exited-early', diagnostic: { code: 'runtime' } });
  expect(source.suspect).toHaveBeenCalledExactlyOnceWith(resolved);
});

test('a deck the compiler refuses keeps the installed toolchain trusted', async () => {
  spawned.mockImplementation(refused);
  const tools = toolchain(location('plugin'));
  const start = createLocalSlidevStarter({
    toolchain: tools,
    isPackaged: true,
    nodeExecutable: '/usr/bin/node',
    platform: 'linux',
  });
  await expect(
    start('/private/deck.md', '/private', '0'.repeat(64), 'default'),
  ).rejects.toBeInstanceOf(LocalSlidevRefusal);
  expect(tools.suspect).not.toHaveBeenCalled();
});
