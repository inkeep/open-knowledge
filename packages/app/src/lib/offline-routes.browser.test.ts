import { APP_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import { parseCloudBrainId, parseCloudServer, storageName } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, test } from 'vitest';
import { forgetRouteBrain, readRouteBrains, rememberRouteBrain } from './offline-routes';

const server = parseCloudServer(location.origin) ?? expect.unreachable('a Cloud server');
const brainId =
  parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable('a brain id');
const routesName =
  storageName(APP_BASES_REMOVED_AT_SIGN_OUT.offlineRoutes, { per: 'app' }) ??
  expect.unreachable('the routes record has a name');

function remember(brainPath: string): void {
  rememberRouteBrain(brainPath, {
    host: 'cloud',
    account: { server, accountId: 'usr_1' },
    workspaceId: 'w1',
    brainId,
  });
}

function stored(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(routesName) ?? '{}');
}

afterEach(() => {
  localStorage.clear();
});

test('an address this build cannot read does not hide the others, stays through a write and can be forgotten', () => {
  remember('/acme/roadmap');
  localStorage.setItem(routesName, JSON.stringify({ ...stored(), '/acme/notes': { brainId: 7 } }));
  remember('/acme/docs');

  expect(readRouteBrains()).toEqual([
    { brainPath: '/acme/roadmap', accountId: 'usr_1', workspaceId: 'w1', brainId },
    { brainPath: '/acme/docs', accountId: 'usr_1', workspaceId: 'w1', brainId },
  ]);
  expect(stored()['/acme/notes']).toEqual({ brainId: 7 });

  forgetRouteBrain('/acme/notes');

  expect(Object.keys(stored())).toEqual(['/acme/roadmap', '/acme/docs']);
});
