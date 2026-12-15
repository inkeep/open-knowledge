import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_CAPABILITY_HEADER } from '@inkeep/openknowledge-core/local-api';
import { type CloudServer, parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { type StorageUsage, sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import {
  completedUploadAnswer,
  createdUploadAnswer,
  installTestCloudUploadQueue,
  testUploadId,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { enterBrain } from './brain-scope';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from './data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from './data/query-client';
import { brainStorageUsageOptions } from './data/settings-reads';
import { installDesktopCloudHost } from './desktop-cloud-host.test-helper';
import {
  __resetStorageUsageForTests,
  getStorageUsage,
  recordCreateStorageWarning,
} from './storage-usage-store';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const ACCOUNT_ID = 'usr_ada';
const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0195ca00-0000-7000-8000-0000000000d1';
const UPLOAD_ID = testUploadId('u1');

afterEach(() => {
  __resetCloudUploadQueueForTests();
  __resetStorageUsageForTests();
});

function showCloudBrainInDesktopWindow(): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs }));
  const host = installDesktopCloudHost({ bound: false, endpoint });
  onTestFinished(() => host.uninstall());
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: ACCOUNT_ID },
      workspaceId: WORKSPACE_ID,
      brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud notes',
  });
  installTestCloudUploadQueue();
  return endpoint;
}

function answerUploadControls(endpoint: LocalEndpointStandIn) {
  let stored = new Uint8Array();
  endpoint.answerCloud('brains.uploads.create', async (request) => {
    const {
      target: { name },
      size,
    } = (await request.json()) as { target: { name: string }; size: number };
    return Response.json(createdUploadAnswer(UPLOAD_ID, { path: `docs/${name}`, name, size }), {
      status: 201,
    });
  });
  endpoint.answerCloud('brains.uploads.complete', async () =>
    completedUploadAnswer(UPLOAD_ID, {
      path: 'docs/photo.png',
      name: 'photo.png',
      size: stored.byteLength,
      etag: '"sha256-etag"',
      digest: { kind: 'sha256', value: await sha256Hex(stored) },
    }),
  );
  return {
    storePart: async (request: Request) => {
      stored = new Uint8Array(await request.arrayBuffer());
      return { partNumber: 1, size: stored.byteLength };
    },
  };
}

function uploadPhoto() {
  const photo = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], 'photo.png', {
    type: 'image/png',
  });
  return cloudUploadQueue().enqueue(photo, { parentDocName: 'docs/note.md' }).settled;
}

function sentTo(endpoint: LocalEndpointStandIn): string[] {
  return endpoint.requests.map(({ method, url }) => `${method} ${url.pathname}`);
}

describe('an upload from a desktop window on a Cloud brain', () => {
  test('sends its control calls as public operations and its bytes on the published part route, through the endpoint, with no credentials', async () => {
    const endpoint = showCloudBrainInDesktopWindow();
    const cloud = answerUploadControls(endpoint);
    endpoint.answerUpload('part', cloud.storePart);

    await expect(uploadPhoto()).resolves.toMatchObject({ kind: 'done', path: 'docs/photo.png' });

    expect(sentTo(endpoint)).toEqual([
      `POST /v1/brains/${BRAIN_ID}/uploads`,
      `PUT /v1/brains/${BRAIN_ID}/uploads/${UPLOAD_ID}/parts/1`,
      `POST /v1/brains/${BRAIN_ID}/uploads/${UPLOAD_ID}/complete`,
    ]);
    const capability = endpoint.address?.capability;
    expect(
      endpoint.requests.map(({ headers, credentials }) => ({
        credentials,
        capability: headers.get(LOCAL_ENDPOINT_CAPABILITY_HEADER),
        account: headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
        authorization: headers.get('authorization'),
        cookie: headers.get('cookie'),
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        credentials: 'omit',
        capability,
        account: ACCOUNT_ID,
        authorization: null,
        cookie: null,
      })),
    );
  });

  test.each(['cloud_unreachable', 'outcome_unknown'] as const)(
    'keeps a part the endpoint answers %s waiting, and sends it again once the Cloud is back',
    async (state) => {
      const endpoint = showCloudBrainInDesktopWindow();
      const cloud = answerUploadControls(endpoint);
      let reachable = false;
      endpoint.answerUpload('part', (request) =>
        reachable ? cloud.storePart(request) : endpoint.stateAnswer(state),
      );
      const settled = uploadPhoto();

      await expect
        .poll(() => [...cloudUploadQueue().jobs().values()].map((job) => job.phase.kind))
        .toEqual(['waiting']);
      reachable = true;
      window.dispatchEvent(new Event('online'));

      await expect(settled).resolves.toMatchObject({ kind: 'done', path: 'docs/photo.png' });
    },
  );

  test('takes a 401 the Cloud gives a part as final', async () => {
    const endpoint = showCloudBrainInDesktopWindow();
    answerUploadControls(endpoint);
    endpoint.answerCloud('brains.uploads.end', () => undefined);
    let parts = 0;
    endpoint.answerUpload('part', () => {
      parts += 1;
      return new Response('Authentication required', { status: 401 });
    });

    await expect(uploadPhoto()).resolves.toMatchObject({ kind: 'failed' });

    expect(parts).toBe(1);
    expect(sentTo(endpoint)).not.toContain(
      `POST /v1/brains/${BRAIN_ID}/uploads/${UPLOAD_ID}/complete`,
    );
  });
});

describe('the storage figure in a desktop window', () => {
  const scope = {
    layer: 'project',
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    brainId: BRAIN_ID,
    brainPath: '/acme/notes',
  } as const;
  const usageAt = (usedBytes: number): StorageUsage => ({
    usedBytes,
    reservedBytes: 0,
    limitBytes: 10_000,
    warnAtBytes: 8_000,
  });

  test('is read on the published usage route through the endpoint, with no credentials', async () => {
    const endpoint = showCloudBrainInDesktopWindow();
    endpoint.answerUpload('usage', () => usageAt(4_000));

    await expect(createQueryClient().query(brainStorageUsageOptions(scope))).resolves.toEqual(
      usageAt(4_000),
    );

    expect(sentTo(endpoint)).toEqual([`GET /v1/brains/${BRAIN_ID}/uploads/usage`]);
    expect(endpoint.requests[0]?.credentials).toBe('omit');
  });

  test('re-arms the upload warning when it reads the brain back under the line', async () => {
    const endpoint = showCloudBrainInDesktopWindow();
    endpoint.answerUpload('usage', () => usageAt(4_000));
    const nearLimit = (detail: string) => [{ code: 'storage_near_limit', detail }];
    expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({
      kind: 'warn',
      detail: 'first',
    });
    expect(recordCreateStorageWarning(nearLimit('second'))).toEqual({ kind: 'quiet' });

    await createQueryClient().query(brainStorageUsageOptions(scope));

    expect(getStorageUsage()).toEqual(usageAt(4_000));
    expect(recordCreateStorageWarning(nearLimit('third'))).toEqual({
      kind: 'warn',
      detail: 'third',
    });
  });
});
