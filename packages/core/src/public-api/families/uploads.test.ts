import { describe, expect, it, test } from 'vitest';
import { resourceIdFromUuid } from '../../resource-ids.ts';
import { createPublicApiClient } from '../client.ts';
import { publicApiContract } from '../contract.ts';
import { buildPublicApiDocument } from '../openapi-document.ts';
import { documentOperations } from '../openapi-document-builders.ts';

const [createInput] = publicApiContract.brains.uploads.create['~orpc'].inputSchemas ?? [];
if (createInput === undefined) throw new Error('brains.uploads.create declares no input schema');

const [importInput] = publicApiContract.brains.files.import['~orpc'].inputSchemas ?? [];
if (importInput === undefined) throw new Error('brains.files.import declares no input schema');

function validated(schema: typeof createInput, input: unknown) {
  const result = schema['~standard'].validate(input);
  if (result instanceof Promise) throw new Error('an input schema validates asynchronously');
  return result;
}

function accepts(input: unknown): boolean {
  return validated(createInput, input).issues === undefined;
}

function parsed(schema: typeof createInput, input: unknown): Record<string, unknown> {
  const result = validated(schema, input);
  if (result.issues !== undefined)
    throw new Error(`refused: ${result.issues.map((issue) => issue.message).join('; ')}`);
  return result.value as Record<string, unknown>;
}

interface PublishedBody {
  readonly properties?: Readonly<Record<string, { readonly enum?: readonly string[] }>>;
}

let publishedDocument: ReturnType<typeof buildPublicApiDocument> | undefined;

async function publishedRequestBody(operationId: string): Promise<PublishedBody> {
  publishedDocument ??= buildPublicApiDocument();
  const operation = documentOperations(await publishedDocument).find(
    (candidate) => candidate.operationId === operationId,
  ) as { requestBody?: { content?: Record<string, { schema?: PublishedBody }> } } | undefined;
  const body = operation?.requestBody?.content?.['application/json']?.schema;
  if (body === undefined) throw new Error(`${operationId} publishes no JSON request body`);
  return body;
}

const BRAIN_ID = '00000000-0000-4000-8000-000000000002';
const HEX = 'a'.repeat(64);
const operation = {
  bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01',
  incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02',
  batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
  operationId: 'create-1',
};
const staged = {
  brainId: BRAIN_ID,
  size: 3,
  contentType: 'text/markdown',
  sha256: HEX,
  target: { kind: 'folder_sync', name: 'notes.md', operation },
};

describe('the brains_uploads_create input', () => {
  test('the published request body documents no channel', async () => {
    const body = await publishedRequestBody('brains_uploads_create');
    expect(body.properties).toHaveProperty('target');
    expect(body.properties).not.toHaveProperty('channel');
  });

  test.each(['desktop_daemon', 'desktop_staging'])(
    'accepts a folder sync staging create with channel %s and keeps the channel',
    (channel) => {
      expect(parsed(createInput, { ...staged, channel })).toMatchObject({
        target: { kind: 'folder_sync' },
        channel,
      });
    },
  );

  test('brains_files_import documents no channel yet still accepts and keeps one', async () => {
    const body = await publishedRequestBody('brains_files_import');
    expect(body.properties).toHaveProperty('path');
    expect(body.properties).not.toHaveProperty('channel');
    expect(
      parsed(importInput, { brainId: BRAIN_ID, path: 'notes.md', base64: 'aGk=', channel: 'cli' }),
    ).toMatchObject({ path: 'notes.md', channel: 'cli' });
  });

  test('a folder sync staging create carries its digest and nothing the staging refuses', () => {
    expect(accepts(staged)).toBe(true);
    expect(accepts({ ...staged, agentHold: false })).toBe(true);
  });

  test.each([
    ['omits sha256', { sha256: undefined }],
    ['names an upload request', { requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b' }],
    ['asks for descriptors', { descriptors: {} }],
    ['holds the name for an agent', { agentHold: true }],
  ])('refuses a folder sync staging create that %s', (_label, change) => {
    expect(accepts({ ...staged, ...change })).toBe(false);
  });

  test('a new file may ask for descriptors, an agent hold and an upload request without a digest', () => {
    expect(
      accepts({
        brainId: BRAIN_ID,
        size: 3,
        target: { kind: 'new', name: 'a.png' },
        descriptors: {},
        agentHold: true,
        requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b',
        idempotencyKey: 'key-1',
      }),
    ).toBe(true);
  });

  test('a replacement takes its version from the target alone', () => {
    const replace = {
      brainId: BRAIN_ID,
      size: 3,
      target: {
        kind: 'replace',
        assetId: resourceIdFromUuid('asset', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e71'),
        ifMatch: '"v1"',
      },
    };
    expect(accepts(replace)).toBe(true);
    expect(accepts({ ...replace, ifMatch: '"v2"' })).toBe(false);
  });
});

const READ_BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const ASSET_ID = 'ast_01jcx3r7m8e9fq2v5w6yz0abcd';

function answering(body: unknown, validation: 'full' | 'except-outputs' = 'full', status = 200) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation,
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body, { status }),
  });
}

test.each([200, 201])(
  'decodes an unfamiliar %i import body without output validation',
  async (status) => {
    const raw = { kind: 'archive', path: 'notes.md' };
    const api = answering(raw, 'except-outputs', status);
    await expect(
      api.brains.files.import({
        brainId: READ_BRAIN_ID,
        path: 'notes.md',
        base64: 'aGk=',
        idempotencyKey: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
      }),
    ).resolves.toMatchObject({ status, body: { kind: 'unknown', raw } });
  },
);

test('full validation preserves future imports and existing matches but rejects incomplete known answers', async () => {
  const raw = { kind: 'archive', id: 'archive-1' };
  const request = {
    brainId: READ_BRAIN_ID,
    path: 'notes.md',
    base64: 'aGk=',
    idempotencyKey: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
  };
  await expect(answering(raw).brains.files.import(request)).resolves.toEqual({
    status: 200,
    body: { kind: 'unknown', raw },
  });
  await expect(answering({ kind: 'asset' }).brains.files.import(request)).rejects.toThrow();
  const create = {
    brainId: READ_BRAIN_ID,
    size: 2,
    target: { kind: 'new' as const, name: 'a.png' },
  };
  await expect(answering(raw).brains.uploads.create(create)).resolves.toEqual({
    kind: 'unknown',
    raw,
  });
  await expect(
    answering({ kind: 'existing_asset' }).brains.uploads.create(create),
  ).rejects.toThrow();
  await expect(answering({ kind: 'upload' }).brains.uploads.create(create)).rejects.toThrow();
});

const complete = {
  kind: 'asset',
  id: ASSET_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  path: 'docs/img/diagram.png',
  createdAt: '2026-12-07T04:00:00.000Z',
  updatedAt: '2026-12-07T04:30:00.000Z',
  size: 2048,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  sha256: 'a'.repeat(64),
  etag: '"b3f1"',
  executable: false,
  status: 'complete',
  assetReason: null,
};

describe('brains_assets_lookup and brains_assets_get', () => {
  it('reads the asset at a path with its download link', async () => {
    const asset = {
      ...complete,
      link: 'https://files.cloud.test/diagram.png?sig=abc',
      expiresAt: '2026-12-07T05:00:00.000Z',
    };
    expect(
      await answering(asset).brains.assets.lookup({
        brainId: READ_BRAIN_ID,
        path: complete.path,
        includeDownloadLink: true,
      }),
    ).toEqual(asset);
  });

  it('reads an asset whose upload ended before it completed, by its ID', async () => {
    const incomplete = {
      ...complete,
      contentType: null,
      sha256: null,
      etag: null,
      status: 'incomplete',
    };
    expect(
      await answering(incomplete).brains.assets.get({ brainId: READ_BRAIN_ID, assetId: ASSET_ID }),
    ).toEqual(incomplete);
  });
});
