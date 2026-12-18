import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BRAIN_SETTINGS,
  createSettingsService,
  type SettingsStore,
  type StoredValues,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';
import { ORPCError } from '@orpc/server';
import { describe, expect, test, vi } from 'vitest';
import { brainSettingsFileStore } from '../brain-settings-file-store.ts';
import { localBrainAuthorizer } from './brain-authorization.ts';
import {
  type BrainSettingsFamilyContext,
  type BrainSettingsHost,
  createBrainSettingsPublicApi,
} from './brain-settings.ts';
import { memorySettingsStore } from './settings-store-contract.test-helper.ts';

const brainId = '12345678-1234-4234-8234-123456789012';
const ROUTE = 'https://brain.test/v1/brains/local/settings';

const UNREADABLE: UnreadableSettings = {
  message:
    'The brain settings file /brains/notes/.openknowledge/config.yml is not valid YAML at line 3, column 3',
  file: '/brains/notes/.openknowledge/config.yml',
  line: 3,
  column: 3,
};

const unreadableRows = {
  'validation.links': {
    value: 'on',
    source: 'unreadable',
    capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
  },
  'content.attachmentFolderPath': {
    value: './{{filename}}.assets',
    source: 'unreadable',
    capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
  },
};

function serving(store: SettingsStore, role: 'editor' | 'viewer' = 'editor') {
  const service = createSettingsService({ settings: BRAIN_SETTINGS, store });
  const afterStored = vi.fn<() => void>();
  const host: BrainSettingsHost<BrainSettingsFamilyContext> = {
    read: async () => ({ service, access: { kind: 'role', role, workspaceReadOnly: false } }),
    change: async () => {
      if (role === 'viewer')
        throw new ORPCError('FORBIDDEN', {
          message: 'This caller may view the brain and not edit it',
        });
      return service;
    },
    afterStored,
  };
  const serve = createBrainSettingsPublicApi({
    projectId: brainId,
    acceptLocalAlias: true,
    authorize: localBrainAuthorizer(brainId),
    settings: host,
  });
  return {
    afterStored,
    read: async (url = ROUTE) => {
      const response = await serve(
        new Request(url, { headers: { 'openknowledge-connection-type': 'cli' } }),
      );
      return { status: response.status, body: await response.json() };
    },
    change: async (change: unknown) => {
      const response = await serve(
        new Request(ROUTE, {
          method: 'PATCH',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify(change),
        }),
      );
      return { status: response.status, body: await response.json() };
    },
  };
}

function storeOf(values: StoredValues) {
  return memorySettingsStore(values);
}

describe("a brain's settings at its server", () => {
  test('the read answers an entry for each setting with its value, its source and whether the caller may change it', async () => {
    const brain = serving(
      storeOf({ 'validation.links': 'off', 'content.attachmentFolderPath': '../outside' }),
    );
    expect(await brain.read()).toEqual({
      status: 200,
      body: {
        settings: {
          'validation.links': {
            value: 'off',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
          'content.attachmentFolderPath': {
            value: './{{filename}}.assets',
            source: 'unusable',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      },
    });
  });

  test('the local brain read names the file and group that blocks a change', async ({
    onTestFinished,
  }) => {
    const folder = await mkdtemp(join(tmpdir(), 'brain-settings-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const store = brainSettingsFileStore(folder);
    await mkdir(dirname(store.path), { recursive: true });
    await writeFile(store.path, '# My settings\nvalidation: false\n');
    const read = await serving(store).read();
    expect(read.body).not.toHaveProperty('unreadable');
    expect(read).toMatchObject({
      status: 200,
      body: {
        settings: {
          'validation.links': {
            value: 'on',
            source: 'unusable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
            problem: { file: store.path, line: 2, column: 1 },
          },
        },
      },
    });
  });

  test('a brain the server does not hold is not found', async () => {
    const brain = serving(storeOf({}));
    expect(
      (
        await brain.read(
          'https://brain.test/v1/brains/87654321-4321-4321-8321-210987654321/settings',
        )
      ).status,
    ).toBe(404);
  });

  test('a change is applied whole, answers the settings read after it, and is followed by the host', async () => {
    const brain = serving(storeOf({ 'content.attachmentFolderPath': '/attachments' }));
    const changed = await brain.change({
      set: { 'validation.links': 'off' },
      reset: ['content.attachmentFolderPath'],
    });
    expect(changed.status).toBe(200);
    expect(changed.body.settings).toEqual({
      'validation.links': {
        value: 'off',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'content.attachmentFolderPath': {
        value: './{{filename}}.assets',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    });
    expect((await brain.read()).body.settings).toEqual(changed.body.settings);
    expect(brain.afterStored).toHaveBeenCalledTimes(1);
  });

  test('a change answers its commit even when an outside edit breaks the file before the reply', async ({
    onTestFinished,
  }) => {
    const folder = await mkdtemp(join(tmpdir(), 'brain-settings-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const store = brainSettingsFileStore(folder);
    const broken = 'validation:\n  links: on\n  links: off\n';
    let committed: string | undefined;
    const brain = serving({
      load: store.load,
      async apply(...args) {
        const applied = await store.apply(...args);
        if (applied.kind === 'stored') {
          committed = await readFile(store.path, 'utf8');
          await writeFile(store.path, broken);
        }
        return applied;
      },
    });
    const change = { set: { 'validation.links': 'off' } };
    const saved = await brain.change(change);
    expect(committed).toContain('links: off');
    expect(await readFile(store.path, 'utf8')).toBe(broken);
    expect(saved).toMatchObject({
      status: 200,
      body: { settings: { 'validation.links': { value: 'off', source: 'chosen' } } },
    });
    expect(saved.body).not.toHaveProperty('unreadable');
    const location = { file: store.path, line: 3, column: 3 };
    expect(await brain.read()).toEqual({
      status: 200,
      body: {
        unreadable: { ...location, message: expect.stringContaining(store.path) },
        settings: unreadableRows,
      },
    });
    const refused = await brain.change(change);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'SETTINGS_UNREADABLE',
      data: { location, reasons: ['settings_unreadable'] },
    });
    expect(await readFile(store.path, 'utf8')).toBe(broken);
    expect(brain.afterStored).toHaveBeenCalledTimes(1);
  });

  test('a change that stores nothing succeeds and is not followed by the host', async () => {
    const brain = serving(storeOf({ 'validation.links': 'off' }));
    const changed = await brain.change({
      set: { 'validation.links': 'off' },
      reset: ['content.attachmentFolderPath'],
    });
    expect(changed.status).toBe(200);
    expect(changed.body.settings['validation.links']).toEqual({
      value: 'off',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(brain.afterStored).not.toHaveBeenCalled();
  });

  test.each([
    ['a setting the brain does not serve', { set: { 'editor.wordWrap': true } }],
    ['a value the setting refuses', { set: { 'validation.links': 'loud' } }],
    ['a setting twice', { reset: ['validation.links', 'validation.links'] }],
    [
      'one setting in both set and reset',
      { set: { 'validation.links': 'off' }, reset: ['validation.links'] },
    ],
    ['no setting', {}],
    ['an unknown top-level property', { set: { 'validation.links': 'off' }, mode: 'strict' }],
  ])('a change that names %s is a bad request and changes nothing', async (_case, change) => {
    const brain = serving(storeOf({ 'validation.links': 'on' }));
    const refused = await brain.change(change);
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('BAD_REQUEST');
    expect((await brain.read()).body.settings['validation.links']).toEqual({
      value: 'on',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    });
    expect(brain.afterStored).not.toHaveBeenCalled();
  });

  test('a caller who may view and not change sees no entry it may change, and its change is refused and changes nothing', async () => {
    const brain = serving(storeOf({ 'validation.links': 'off' }), 'viewer');
    const read = await brain.read();
    expect(read.body.settings['validation.links'].capabilities.change).toEqual({
      allowed: false,
      reasons: ['insufficient_role'],
    });
    expect(read.body.settings['content.attachmentFolderPath'].capabilities.change).toEqual({
      allowed: false,
      reasons: ['insufficient_role'],
    });
    expect((await brain.change({ set: { 'validation.links': 'on' } })).status).toBe(403);
    expect((await brain.read()).body.settings['validation.links'].value).toBe('off');
    expect(brain.afterStored).not.toHaveBeenCalled();
  });

  test('stored settings that cannot be read answer defaults that cannot be changed with the reason, and refuse a change', async () => {
    const brain = serving({
      load: async () => ({ kind: 'unreadable', unreadable: UNREADABLE }),
      apply: async () => ({ kind: 'unreadable', unreadable: UNREADABLE }),
    });
    expect(await brain.read()).toEqual({
      status: 200,
      body: {
        settings: unreadableRows,
        unreadable: UNREADABLE,
      },
    });
    const refused = await brain.change({ set: { 'validation.links': 'off' } });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'SETTINGS_UNREADABLE',
      message: UNREADABLE.message,
      data: {
        location: { file: UNREADABLE.file, line: 3, column: 3 },
        reasons: ['settings_unreadable'],
      },
    });
    expect(refused.body).not.toHaveProperty('data.reason');
    expect(brain.afterStored).not.toHaveBeenCalled();
  });
});
