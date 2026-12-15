import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { type StoredDatabaseName, storedDatabaseExists } from './browser-storage/indexed-db';
import { readOfflineListing, writeOfflineListing } from './offline-listing-store';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '66666666-7777-4888-9999-aaaaaaaaaaaa';

function signIn(brainId: string, accountId: string): void {
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function showCloudBrain(accountId: string, brainId = CLOUD_BRAIN): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  signIn(brainId, accountId);
}

function openLocalWebUi(brainId: string): void {
  issued(parseDeviceBrainId(brainId));
  signIn(brainId, 'local-user');
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test("a Cloud brain's saved listing is kept under that brain and its account, apart from an account whose id begins the same and from another brain", async () => {
  showCloudBrain('usr_1');
  await writeOfflineListing('pages', ['a.md']);

  expect(
    await storedDatabaseExists(
      'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:offline-listing-v1' as StoredDatabaseName,
    ),
  ).toBe(true);

  showCloudBrain('usr_12');
  expect(await readOfflineListing('pages')).toBeNull();

  showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
  expect(await readOfflineListing('pages')).toBeNull();

  showCloudBrain('usr_1');
  expect(await readOfflineListing('pages')).toEqual(['a.md']);
});

test('on the local web UI a saved listing is kept under the brain its server named', async () => {
  openLocalWebUi(LOCAL_BRAIN);
  await writeOfflineListing('pages', ['a.md']);

  expect(
    await storedDatabaseExists(
      'ok@local/11111111-2222-4333-8444-555555555555:offline-listing-v1' as StoredDatabaseName,
    ),
  ).toBe(true);

  openLocalWebUi(OTHER_LOCAL_BRAIN);
  expect(await readOfflineListing('pages')).toBeNull();

  openLocalWebUi(LOCAL_BRAIN);
  expect(await readOfflineListing('pages')).toEqual(['a.md']);
});
