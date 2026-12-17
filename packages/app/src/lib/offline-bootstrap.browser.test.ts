import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { readOfflineBootstrap, saveOfflineBootstrap } from './offline-bootstrap';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer('https://app.openknowledge.com'));
const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_BRAIN_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d';
const BOOTSTRAP_OF_BRAIN =
  'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1a2b/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:offline-bootstrap-v1';

const config = { projectId: BRAIN_ID, projectName: 'Field notes', runtimeProfile: 'store-backed' };
const principal: Principal = {
  id: 'usr_1a2b',
  displayName: 'A',
  displayEmail: 'a@example.com',
  display_name: 'A',
  display_email: 'a@example.com',
  source: 'synthesized',
  createdAt: '2026-09-21T00:00:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
};

function showCloudBrain(accountId: string, brainId = BRAIN_ID): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Field notes',
  });
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
  localStorage.clear();
});

describe('the offline start of a shown Cloud brain', () => {
  test("is kept under the brain's name and read back", () => {
    showCloudBrain('usr_1a2b');
    saveOfflineBootstrap(config, principal);

    expect(Object.keys(localStorage)).toEqual([BOOTSTRAP_OF_BRAIN]);
    expect(readOfflineBootstrap()).toMatchObject({ config, principal: { id: 'usr_1a2b' } });
  });

  test('saved by an app that named the identity time created_at is read back with that time as createdAt', () => {
    showCloudBrain('usr_1a2b');
    localStorage.setItem(
      BOOTSTRAP_OF_BRAIN,
      JSON.stringify({
        v: 2,
        config,
        principal: {
          id: 'usr_1a2b',
          displayName: 'A',
          displayEmail: 'a@example.com',
          display_name: 'A',
          display_email: 'a@example.com',
          source: 'authenticated',
          created_at: '2026-09-20T08:30:00.000Z',
          role: 'owner',
          ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
        },
        savedAt: 1_790_000_000_000,
      }),
    );

    expect(readOfflineBootstrap()).toMatchObject({
      config,
      principal: { id: 'usr_1a2b', createdAt: '2026-09-20T08:30:00.000Z' },
      savedAt: 1_790_000_000_000,
    });
  });

  test('saved by an app that named the document capability createDocument is read back with it as createDocuments', () => {
    showCloudBrain('usr_1a2b');
    const { capabilities } = brainCapabilities({
      kind: 'role',
      role: 'editor',
      workspaceReadOnly: false,
      limits: { documentStorage: 'over', assetStorage: 'within' },
    });
    const { createDocuments, ...otherCapabilities } = capabilities;
    localStorage.setItem(
      BOOTSTRAP_OF_BRAIN,
      JSON.stringify({
        v: 2,
        config,
        principal: {
          ...principal,
          capabilities: { ...otherCapabilities, createDocument: createDocuments },
        },
        savedAt: 1_790_000_000_000,
      }),
    );

    expect(readOfflineBootstrap()).toMatchObject({
      config,
      principal: { id: 'usr_1a2b', capabilities },
    });
  });

  test.each([
    ['an app that saved your brain role beside it', { role: 'viewer' }],
    ['an app that saved no brain role', {}],
  ])('saved by %s is read back with its capabilities', (_case, role) => {
    showCloudBrain('usr_1a2b');
    const saved = brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: true });
    localStorage.setItem(
      BOOTSTRAP_OF_BRAIN,
      JSON.stringify({
        v: 2,
        config,
        principal: { ...principal, ...role, ...saved },
        savedAt: 1_790_000_000_000,
      }),
    );

    expect(readOfflineBootstrap()).toMatchObject({
      config,
      principal: { id: 'usr_1a2b', capabilities: saved.capabilities },
    });
  });

  test('is not read for the same brain under another account, including one whose id begins the same way, or for another brain', () => {
    showCloudBrain('usr_12');
    saveOfflineBootstrap(config, { ...principal, id: 'usr_12' });
    expect(readOfflineBootstrap()?.principal?.id).toBe('usr_12');

    showCloudBrain('usr_1');
    expect(readOfflineBootstrap()).toBeNull();
    showCloudBrain('usr_12', OTHER_BRAIN_ID);
    expect(readOfflineBootstrap()).toBeNull();
  });

  test('is neither kept nor read while no Cloud brain is shown', () => {
    showCloudBrain('usr_1a2b');
    saveOfflineBootstrap(config, principal);
    expect(readOfflineBootstrap()).not.toBeNull();

    switchBrainScope({ brainPath: null });
    expect(readOfflineBootstrap()).toBeNull();
    enterListedBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
      server: 'http://127.0.0.1:4100',
      name: 'Field notes',
      folder: '/Users/someone/notes',
    });
    expect(readOfflineBootstrap()).toBeNull();
    saveOfflineBootstrap({ ...config, projectName: 'Local notes' }, principal);
    expect(Object.keys(localStorage)).toEqual([BOOTSTRAP_OF_BRAIN]);
  });
});
