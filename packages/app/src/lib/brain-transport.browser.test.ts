import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { afterEach, expect, test, vi } from 'vitest';
import { cloudUploadClient } from '@/editor/image-upload/cloud-upload-queue';
import { setBrowserBrainId } from './brain-capabilities';
import { setBrainDataPath, switchBrainScope } from './brain-scope';
import { defaultCollabWsUrl } from './cc1';
import { installClientFetchWrapper } from './client-fetch';
import { createWebClients, pageCloudServer } from './data/clients/web-clients';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import { connectBrainPublicApi } from './public-api-client';

afterEach(() => {
  switchBrainScope({ brainPath: null });
  resetPageAccountForTests();
  vi.unstubAllGlobals();
});
test('bootstrap, public APIs, settings, uploads, assets and the socket use the stable brain base', async () => {
  const rawBrainId = '11111111-2222-4333-8444-555555555555';
  const requests: { path: string; principal: string | null }[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      path: new URL(String(url), location.origin).pathname,
      principal: new Headers(init?.headers).get('openknowledge-expected-principal-id'),
    });
    return Response.json(
      { defined: false, code: 'FORBIDDEN', message: 'Test refusal' },
      { status: 403 },
    );
  });
  installClientFetchWrapper();
  switchBrainScope({ brainPath: '/team/readable-name' });
  setBrainDataPath(rawBrainId);
  setBrowserBrainId(rawBrainId);
  bindPageAccount('account-a');
  await fetch('/api/config');
  const api = await connectBrainPublicApi({ validation: 'full' });
  if (api === undefined) throw new Error('project client unavailable');
  await expect(api.brains.server.get({ brainId: rawBrainId })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  const server = pageCloudServer();
  const brainId = parseCloudBrainId(rawBrainId);
  if (brainId === undefined) throw new Error(`not a brain id: ${rawBrainId}`);
  const brain = createWebClients({
    cloudServer: server,
    onSignedIn: () => {},
  }).cloudBrain({
    host: 'cloud',
    account: { server, accountId: 'account-a' },
    workspaceId: 'team',
    brainId,
  });
  await expect(brain.api.brains.settings.get({ brainId })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await cloudUploadClient.usage();
  await cloudUploadClient.create({
    target: { kind: 'new', name: 'photo.png', parentDocumentPath: 'shared.md' },
    size: 100,
    contentType: 'image/png',
  });
  expect(requests).toEqual([
    { path: `/brains/${rawBrainId}/api/config`, principal: 'account-a' },
    { path: `/brains/${rawBrainId}/v1/brains/${rawBrainId}/server`, principal: 'account-a' },
    { path: `/brains/${rawBrainId}/v1/brains/${rawBrainId}/settings`, principal: 'account-a' },
    {
      path: `/brains/${rawBrainId}/v1/brains/${rawBrainId}/uploads/usage`,
      principal: 'account-a',
    },
    { path: `/brains/${rawBrainId}/v1/brains/${rawBrainId}/uploads`, principal: 'account-a' },
  ]);
  expect(new URL(defaultCollabWsUrl()).pathname).toBe(`/brains/${rawBrainId}/collab`);
  expect(assetHref('images/photo.png')).toContain(`/brains/${rawBrainId}/`);
});
