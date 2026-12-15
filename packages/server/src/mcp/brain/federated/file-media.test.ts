import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { ORPCError } from '@orpc/server';
import { expect, test } from 'vitest';
import { runFileMedia } from './file-media.ts';
import type { FederatedApiCall, FederatedBrains } from './types.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const DOCUMENT = '22222222-2222-4222-8222-222222222222';
const PREFIXED_BRAIN = resourceIdFromUuid('brain', BRAIN);

function guestBrains() {
  const calls: FederatedApiCall[] = [];
  const projects: FederatedBrains = {
    list: async () => [],
    call: async () => {
      throw new Error('a guest file read goes to the API, not to a brain');
    },
    callApi: async (call) => {
      calls.push(call);
      return {};
    },
  };
  return { projects, calls };
}

async function guestRead(brain: string) {
  const { projects, calls } = guestBrains();
  const result = await runFileMedia(
    { brain, documentId: DOCUMENT, path: 'diagram.png' },
    projects,
    AbortSignal.timeout(5_000),
  );
  return { result, brainIds: calls.map((call) => call.input.brainId) };
}

test('a guest file read takes an opaque brain ID as given', async () => {
  expect((await guestRead(BRAIN)).brainIds).toEqual([BRAIN]);
  expect((await guestRead(PREFIXED_BRAIN)).brainIds).toEqual([PREFIXED_BRAIN]);
  expect((await guestRead('Cloud-brain:1')).brainIds).toEqual(['Cloud-brain:1']);
});

test('a guest file read by qualified alias asks for the brain ID without sending a request', async () => {
  const { result, brainIds } = await guestRead('acme/wine');
  expect(brainIds).toEqual([]);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'invalid-arguments',
      message: expect.stringContaining('list_my_shared returns as brainId'),
      retryable: false,
    },
  });
});

test('a file read with documentId names the file by path or reference, never by its ID', async () => {
  const { projects, calls } = guestBrains();
  const result = await runFileMedia(
    { brain: BRAIN, documentId: DOCUMENT, assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2' },
    projects,
    AbortSignal.timeout(5_000),
  );

  expect(calls).toEqual([]);
  expect(result.structuredContent).toEqual({
    error: {
      code: 'invalid-arguments',
      message:
        'With documentId, name the file by path or by the reference the document embeds it with. A brain member reads a file by assetId without documentId.',
      retryable: false,
    },
  });
});

const VERSION = `aver_${'1'.repeat(26)}`;
const embedded = {
  kind: 'asset',
  id: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  path: 'img/diagram.png',
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  size: 4,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  sha256: null,
  etag: 'etag-current',
  executable: false,
  status: 'complete',
  assetReason: null,
  link: 'https://files.example.test/current',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const embeddedVersion = {
  version: VERSION,
  name: 'diagram.png',
  etag: 'etag-older',
  size: 3,
  contentType: 'image/png',
  assetClass: 'png',
  source: 'upload',
  createdBy: null,
  createdAt: new Date(0).toISOString(),
  current: false,
  restoredFrom: null,
  link: 'https://files.example.test/older',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};

function versionedBrains(versionAnswer: () => unknown) {
  const calls: { route: string; input: Record<string, unknown> }[] = [];
  const projects: FederatedBrains = {
    list: async () => [],
    call: async () => {
      throw new Error('a file read with documentId goes to the API, not to a brain');
    },
    callApi: async ({ path, input }) => {
      const route = path.join('.');
      calls.push({ route, input });
      return route === 'brains.assets.versions.get' ? versionAnswer() : embedded;
    },
  };
  return { projects, calls };
}

test('a file read with documentId and a version reads the file without the version, then that version by the ID the read answered', async () => {
  const { projects, calls } = versionedBrains(() => embeddedVersion);
  const result = await runFileMedia(
    { brain: BRAIN, documentId: DOCUMENT, reference: 'diagram.png', version: VERSION },
    projects,
    AbortSignal.timeout(5_000),
  );

  expect(calls).toEqual([
    {
      route: 'brains.assets.lookup',
      input: {
        brainId: BRAIN,
        documentId: DOCUMENT,
        reference: 'diagram.png',
        includeDownloadLink: true,
      },
    },
    {
      route: 'brains.assets.versions.get',
      input: {
        params: { brainId: BRAIN, assetId: embedded.id, version: VERSION },
        query: { includeDownloadLink: true },
      },
    },
  ]);
  expect(result.structuredContent).toEqual({
    path: embedded.path,
    assetId: embedded.id,
    contentType: embeddedVersion.contentType,
    size: embeddedVersion.size,
    etag: embeddedVersion.etag,
    link: embeddedVersion.link,
    expiresAt: embeddedVersion.expiresAt,
  });
});

test('a file read with documentId and a version from a brain still naming the version time timestamp answers that version', async () => {
  const { createdAt, ...untimed } = embeddedVersion;
  const { projects } = versionedBrains(() => ({ ...untimed, timestamp: createdAt }));
  const result = await runFileMedia(
    { brain: BRAIN, documentId: DOCUMENT, reference: 'diagram.png', version: VERSION },
    projects,
    AbortSignal.timeout(5_000),
  );

  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual({
    path: embedded.path,
    assetId: embedded.id,
    contentType: embeddedVersion.contentType,
    size: embeddedVersion.size,
    etag: embeddedVersion.etag,
    link: embeddedVersion.link,
    expiresAt: embeddedVersion.expiresAt,
  });
});

test('a file read with documentId whose version read is refused answers the refusal, not the current file', async () => {
  const { projects, calls } = versionedBrains(() => {
    throw new ORPCError('FORBIDDEN', { message: 'Project access denied' });
  });
  const result = await runFileMedia(
    { brain: BRAIN, documentId: DOCUMENT, path: 'img/diagram.png', version: VERSION },
    projects,
    AbortSignal.timeout(5_000),
  );

  expect(calls.map(({ route }) => route)).toEqual([
    'brains.assets.lookup',
    'brains.assets.versions.get',
  ]);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).not.toHaveProperty('link');
  expect(result.structuredContent).toMatchObject({
    error: { code: 'forbidden', status: 403, retryable: false, message: expect.any(String) },
  });
});
