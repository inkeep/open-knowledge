import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  cloudFederatedMcpPointerPath,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { expect, onTestFinished, test, vi } from 'vitest';
import { writeSyncedFolderRegistry } from '../../brain/synced-folder-registry.test-helper.ts';
import { cliCloudPointerPath } from '../../commands/pointer.ts';
import { brainIndexFiles } from '../../integrations/discovery-catalog.ts';
import { PRE_RENAME_NPM_PACKAGE } from '../../npm-package.ts';
import { detectEarlierVersionSignal, homeDirForStateRoot } from './earlier-version-guidance.ts';
import { createFederatedLocalBrains } from './federated-brains.ts';
import { cloudPipeServeOptions } from './pipe-serve.ts';

const guide = 'https://openknowledge.com/docs/migrate/v0-to-v1';
const fallback = `npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`;

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'ok-migration-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const context = { home, stateRoot: join(home, '.openknowledge'), startupCwd: home, env: {} };
  expect(
    detectEarlierVersionSignal(context),
    'no v0 state above the temporary folder',
  ).toBeUndefined();
  return context;
}

test('initialization offers both migration routes for a v0 home with no brains', () => {
  const context = fixture();
  mkdirSync(join(context.home, '.ok'));
  writeFileSync(join(context.home, '.ok/config.yml'), '');
  const { instructions } = cloudPipeServeOptions({}, context);
  expect(instructions).toContain(guide);
  expect(instructions).toContain(fallback);
});

test.each(['.ok', '.ok-beta', '.ok-cloud'])('only nonempty %s home state counts', (folder) => {
  const context = fixture();
  const dir = join(context.home, folder);
  expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
  mkdirSync(dir);
  expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
  writeFileSync(join(dir, 'state'), '');
  expect(cloudPipeServeOptions({}, context).instructions).toContain(guide);
});

test('only the retired channel signals a possible v0 setup without disk evidence', () => {
  const context = fixture();
  const env = { OK_CHANNEL: ' beta ' };
  expect(
    detectEarlierVersionSignal({ env: { OK_CHANNEL: ' ', OPENKNOWLEDGE_CHANNEL: 'beta' } }),
  ).toBeUndefined();
  expect(detectEarlierVersionSignal({ env })).toBe('retired-channel');
  const { instructions } = cloudPipeServeOptions({}, { ...context, env });
  expect(instructions).toContain('OK_CHANNEL');
  expect(instructions).toContain(guide);
  expect(instructions).toContain(fallback);
  expect(instructions).toMatch(/if any/i);
});

test('an ancestor marker counts even beside unimported settings, without exposing paths', () => {
  const context = fixture();
  const project = join(context.home, 'untrusted-\u202enotes');
  const startupCwd = join(project, 'nested');
  mkdirSync(startupCwd, { recursive: true });
  mkdirSync(join(project, '.ok'));
  expect(detectEarlierVersionSignal({ startupCwd })).toBe('disk');
  mkdirSync(join(project, '.openknowledge'));
  writeFileSync(join(project, '.openknowledge/config.yml'), '');
  const { instructions } = cloudPipeServeOptions({}, { ...context, startupCwd });
  expect(instructions).toContain(guide);
  expect(instructions).not.toContain('untrusted-');
});

test('neither the real home nor the configured home is a project, including through links', () => {
  const { home } = fixture();
  const actual = join(home, 'actual');
  const link = join(home, 'link');
  mkdirSync(join(actual, '.ok'), { recursive: true });
  mkdirSync(join(home, '.ok'));
  symlinkSync(actual, link, 'junction');
  vi.stubEnv('HOME', link);
  vi.stubEnv('USERPROFILE', link);
  onTestFinished(() => vi.unstubAllEnvs());
  expect(detectEarlierVersionSignal({ home, startupCwd: actual })).toBeUndefined();
  expect(detectEarlierVersionSignal({ home, startupCwd: 'relative' })).toBeUndefined();
});

test.each([
  'project.sqlite',
  'project.json',
  'local/import-progress.json',
  '.openknowledge/local/import-progress.json',
])('initialization ignores deleted brains and suppresses guidance for %s', (marker) => {
  const context = { ...fixture(), env: { OK_CHANNEL: 'beta' } };
  const store = join(context.stateRoot, 'brains');
  const entry = join(store, 'active');
  mkdirSync(join(store, '.deleted'), { recursive: true });
  writeFileSync(join(store, '.deleted/project.sqlite'), '');
  expect(cloudPipeServeOptions({}, context).instructions).toContain(guide);
  mkdirSync(dirname(join(entry, marker)), { recursive: true });
  writeFileSync(join(entry, marker), '');
  expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
});

test.each(['app', 'cli'])('%s sign-in outweighs a cached empty Cloud index', (source) => {
  const context = { ...fixture(), env: { OK_CHANNEL: 'beta' } };
  const { home } = context;
  const index = brainIndexFiles(home).path;
  mkdirSync(dirname(index), { recursive: true });
  writeFileSync(index, JSON.stringify({ catalogAccount: 'test', brains: [] }));
  expect(cloudPipeServeOptions({}, context).instructions).toContain(guide);
  const pointer = {
    issuer: 'https://example.invalid/auth',
    resource: 'https://example.invalid/mcp',
    keyringService: 'test',
  };
  if (source === 'app') writeFederatedMcpPointer(home, pointer);
  else {
    const path = cliCloudPointerPath(home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(pointer));
  }
  expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
});

test('an unreadable CLI sign-in keeps initialization quiet', () => {
  const context = { ...fixture(), env: { OK_CHANNEL: 'beta' } };
  const path = cliCloudPointerPath(context.home);
  mkdirSync(dirname(path), { recursive: true });
  expect(cloudPipeServeOptions({}, context).instructions).toContain(guide);
  writeFileSync(path, '{');
  expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
});

test.each(['app pointer', 'cli pointer', 'brain store', 'brain record', 'v0 home'] as const)(
  'a filesystem loop at the %s keeps initialization quiet',
  (location) => {
    const { home, stateRoot } = fixture();
    const path = {
      'app pointer': cloudFederatedMcpPointerPath(home),
      'cli pointer': cliCloudPointerPath(home),
      'brain store': join(stateRoot, 'brains'),
      'brain record': join(stateRoot, 'brains/active/project.sqlite'),
      'v0 home': join(home, '.ok'),
    }[location];
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(path, path);
    const context = { home, stateRoot, startupCwd: home, env: { OK_CHANNEL: 'beta' } };
    if (location === 'v0 home') expect(detectEarlierVersionSignal(context)).toBeUndefined();
    expect(cloudPipeServeOptions({}, context).instructions).toBeUndefined();
  },
);

test('an unavailable local brain is not an empty library', async () => {
  const { home, stateRoot } = fixture();
  const view = createFederatedLocalBrains({
    stateRoot,
    env: { OK_CHANNEL: 'beta' },
    discover: () => [
      { kind: 'unavailable', reason: 'folder-missing', directory: home, message: 'Missing folder' },
    ],
  });
  onTestFinished(() => view.close());
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).toEqual(['Missing folder']);
});

test.each(['local creation', 'Cloud call'])(
  'a %s clears v0 guidance before the next catalog refresh',
  async (action) => {
    const { home, stateRoot } = fixture();
    const target = { id: 'cloud:acme/wiki', scope: 'acme', name: 'wiki' };
    const view = createFederatedLocalBrains({
      stateRoot,
      env: { OK_CHANNEL: 'beta' },
      discover: () => [],
      createLocalBrain: async () => ({ kind: 'opening', folder: home, message: 'opening' }),
      cloud: {
        owns: (brain) => brain.id === target.id,
        complete: () => true,
        list: async () => [],
        committed: () => [],
        settled: () => ({ reach: 'online' }),
        notice: () => undefined,
        signedOutHint: '',
        outcomeId: () => 1,
        bound: () => undefined,
        call: async () => ({ content: [{ type: 'text', text: 'done' }] }),
      },
    });
    onTestFinished(() => view.close());
    expect(view.notices?.()).toEqual([]);
    expect(await view.list({ fresh: true })).toEqual([]);
    expect(view.notices?.()).toContainEqual(expect.stringContaining(guide));
    if (action === 'local creation') {
      expect(await view.createLocalBrain?.({ source: 'existing', folder: home })).toMatchObject({
        kind: 'opening',
      });
    } else {
      const reply = await view.call(target, {
        tool: 'exec',
        arguments: { command: 'ls' },
        readOnly: true,
        client: undefined,
        signal: new AbortController().signal,
      });
      expect(reply).toMatchObject({ content: [{ type: 'text', text: 'done' }] });
    }
    expect(view.takeNotices?.()).toEqual([]);
    await view.list({ fresh: true });
    expect(view.notices?.()).toEqual([]);
  },
);

test('a sign-in after a signed-out list clears v0 guidance', async () => {
  const { home, stateRoot } = fixture();
  const view = createFederatedLocalBrains({
    stateRoot,
    env: { OK_CHANNEL: 'beta' },
    discover: () => [],
    cloud: {
      owns: () => false,
      complete: () => false,
      list: async () => [],
      committed: () => [],
      settled: () => ({ reach: 'signed-out' }),
      notice: () => undefined,
      signedOutHint: '',
      outcomeId: () => 1,
      bound: () => undefined,
      call: async () => ({ content: [] }),
    },
  });
  onTestFinished(() => view.close());
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).toContainEqual(expect.stringContaining(guide));
  writeFederatedMcpPointer(home, {
    issuer: 'https://example.invalid/auth',
    resource: 'https://example.invalid/mcp',
    keyringService: 'test',
  });
  expect(view.notices?.()).not.toContainEqual(expect.stringContaining(guide));
});

test('a brain the app opens after an empty list clears v0 guidance from the pinned default', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { home, stateRoot } = fixture();
  const projectId = 'c1345678-1234-4234-8234-123456789012';
  const directory = join(stateRoot, 'brains', projectId);
  let entries: LocalBrainEntry[] = [];
  const view = createFederatedLocalBrains({
    stateRoot,
    pinned: 'notes',
    env: { OK_CHANNEL: 'beta' },
    discover: () => entries,
  });
  onTestFinished(() => view.close());
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).toContainEqual(expect.stringContaining(guide));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'project.sqlite'), '');
  entries = [
    {
      kind: 'imported',
      scope: 'this-device',
      alias: 'notes',
      projectId,
      directory,
      contentRoot: home,
      projectRoot: home,
      databasePath: join(directory, 'project.sqlite'),
      lockDir: join(home, '.openknowledge', 'local'),
    },
  ];
  vi.setSystemTime(Date.now() + 60_000);
  expect((await view.current?.())?.id).toBe(projectId);
  expect(view.takeNotices?.()).not.toContainEqual(expect.stringContaining(guide));
});

test('an unreadable brain store keeps the brains list quiet', async () => {
  const { stateRoot } = fixture();
  const view = createFederatedLocalBrains({ stateRoot, env: { OK_CHANNEL: 'beta' } });
  onTestFinished(() => view.close());
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).toContainEqual(expect.stringContaining(guide));
  const store = join(stateRoot, 'brains');
  mkdirSync(stateRoot, { recursive: true });
  symlinkSync(store, store);
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).not.toContainEqual(expect.stringContaining(guide));
});

test('only product state folders identify a home', () => {
  const { home } = fixture();
  for (const name of [
    '.openknowledge',
    '.openknowledge-beta',
    '.openknowledge-cloud',
    '.openknowledge-dev',
  ]) {
    expect(homeDirForStateRoot(join(home, name))).toBe(home);
  }
  expect(homeDirForStateRoot(join(home, 'arbitrary'))).toBeUndefined();
});

test('synced folder instructions take precedence over v0 state', () => {
  const context = fixture();
  const index = brainIndexFiles(context.home).path;
  mkdirSync(dirname(index), { recursive: true });
  writeFileSync(index, JSON.stringify({ catalogAccount: 'test', brains: [{ name: 'wiki' }] }));
  const folder = join(context.home, 'wiki');
  writeSyncedFolderRegistry(context.stateRoot, [
    { folder, projectUrl: 'https://example.invalid/projects/wiki' },
  ]);
  const initial = cloudPipeServeOptions({}, context).instructions;
  expect(initial).toContain(folder);
  expect(cloudPipeServeOptions({}, { ...context, env: { OK_CHANNEL: 'beta' } }).instructions).toBe(
    initial,
  );
});

test('the shared host never takes the retired channel from its own environment', async () => {
  const { stateRoot } = fixture();
  vi.stubEnv('OK_CHANNEL', 'beta');
  onTestFinished(() => vi.unstubAllEnvs());
  const view = createFederatedLocalBrains({ stateRoot, discover: () => [] });
  onTestFinished(() => view.close());
  expect(await view.list({ fresh: true })).toEqual([]);
  expect(view.notices?.()).toEqual([]);
});
