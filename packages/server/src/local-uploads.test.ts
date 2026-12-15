import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  CLOUD_UPLOAD_AGENT_HOLD_MS,
  CLOUD_UPLOAD_IDLE_EXPIRY_MS,
  CLOUD_UPLOAD_OPEN_PER_MEMBER,
  formatUploadEtag,
} from '@inkeep/openknowledge-core/uploads';
import { expect, onTestFinished, test } from 'vitest';
import {
  createLocalUploads,
  type LocalUploadCreate,
  refused,
  type UploadedItemReads,
} from './local-uploads.ts';
import { getLogger } from './logger.ts';
import { createAssetService } from './services/assets.ts';
import { LocalAssetStore } from './storage/local-asset-store.ts';

const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';
const BYTES = Buffer.from('a stored file');
const SHA256 = createHash('sha256').update(BYTES).digest('hex');
const CALLER = {
  principalId: 'principal-local',
  user: { userId: 'principal-local', name: 'Local', image: null, email: '' },
};
const ASSET_ID_PREFIX = 'ast_';
const OTHER_BYTES = Buffer.from('another version');
const OTHER_SHA256 = createHash('sha256').update(OTHER_BYTES).digest('hex');
const etagOf = (sha256: string) => formatUploadEtag({ kind: 'sha256', value: sha256 });
const readsHolding = (sha256: string): UploadedItemReads => ({
  asset: async (assetId) => ({
    kind: 'asset',
    id: assetId,
    brainId: BRAIN_ID,
    path: assetId.slice(ASSET_ID_PREFIX.length),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    size: BYTES.byteLength,
    contentType: 'application/octet-stream',
    assetClass: 'generic',
    mediaKind: null,
    sha256,
    etag: etagOf(sha256),
    executable: false,
    status: 'complete',
    assetReason: null,
  }),
  document: async () => undefined,
});
const READS = readsHolding(SHA256);

function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-uploads-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const contentDir = join(root, 'content');
  const uploadStagingDir = join(root, 'staging');
  mkdirSync(contentDir);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir });
  const clock = { at: Date.UTC(2026, 0, 1) };
  const indexed = { yes: true };
  const uploads = createLocalUploads({
    projectId: BRAIN_ID,
    contentDir,
    uploadStagingDir,
    store,
    assets: createAssetService({
      contentDir,
      uploadStagingDir,
      getAssetStore: () => store,
      getAttachmentFolderPath: async () => '',
      isPathIgnored: () => false,
      isPathWithheldFromReads: () => false,
    }),
    attachmentFolderPath: async () => '',
    assetIdFor: (path) =>
      indexed.yes && existsSync(join(contentDir, path)) ? `${ASSET_ID_PREFIX}${path}` : undefined,
    documentIdFor: () => undefined,
    assetPathFor: (assetId) =>
      assetId.startsWith(ASSET_ID_PREFIX) ? assetId.slice(ASSET_ID_PREFIX.length) : undefined,
    canonicalTargetIsReserved: () => false,
    storeRefusal: () => refused('urn:openknowledge:error:storage-error'),
    pausedFolderRefusal: () => undefined,
    log: getLogger('local-uploads-test'),
    now: () => clock.at,
  });
  onTestFinished(() => uploads.close());
  const create = (name: string, extra: Partial<LocalUploadCreate> = {}) =>
    uploads.create(
      CALLER,
      { target: { kind: 'new', name }, size: BYTES.byteLength, ...extra },
      READS,
    );
  const started = async (name: string, extra: Partial<LocalUploadCreate> = {}) => {
    const answer = await create(name, extra);
    if (answer.kind !== 'ok' || answer.value.kind !== 'upload')
      throw new Error(`The create should start: ${JSON.stringify(answer)}`);
    return answer.value.id;
  };
  const sendPart = async (uploadId: string) =>
    expect(
      await uploads.putPart(
        uploadId,
        1,
        { length: BYTES.byteLength, sha256: SHA256 },
        Readable.from([BYTES]),
      ),
    ).toMatchObject({ kind: 'ok' });
  return { contentDir, uploadStagingDir, clock, indexed, uploads, create, started, sendPart };
}

test('an upload names its brain on creation and subsequent reads', async () => {
  const { create, uploads } = rig();
  const answer = await create('file.bin');
  expect(answer).toMatchObject({ kind: 'ok', value: { kind: 'upload', brainId: BRAIN_ID } });
  if (answer.kind !== 'ok' || answer.value.kind !== 'upload') throw new Error('Expected upload');
  expect(await uploads.get(CALLER, answer.value.id, READS)).toMatchObject({
    kind: 'ok',
    value: { brainId: BRAIN_ID },
  });
});

test('a full set of open uploads refuses another until one expires', async () => {
  const { uploadStagingDir, clock, uploads, create, started, sendPart } = rig();
  const first = await started('file-0.bin');
  await sendPart(first);
  for (let index = 1; index < CLOUD_UPLOAD_OPEN_PER_MEMBER; index += 1)
    await started(`file-${index}.bin`);
  expect(readdirSync(uploadStagingDir)).toHaveLength(1);

  expect(await create('one-more.bin')).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:rate-limited',
    capScope: 'member',
    retryAfterSeconds: expect.any(Number),
  });

  clock.at += CLOUD_UPLOAD_IDLE_EXPIRY_MS;
  expect(await create('one-more.bin')).toMatchObject({ kind: 'ok' });
  expect(readdirSync(uploadStagingDir)).toEqual([]);
  expect(await uploads.get(CALLER, first, READS)).toMatchObject({
    kind: 'ok',
    value: { status: 'incomplete', reason: 'expired' },
  });
});

test('a full set that holds agent uploads counts them instead of naming a retry delay', async () => {
  const { create, started } = rig();
  await started('held-0.bin', { agentHold: true });
  await started('held-1.bin', { agentHold: true });
  for (let index = 2; index < CLOUD_UPLOAD_OPEN_PER_MEMBER; index += 1)
    await started(`file-${index}.bin`);

  expect(await create('one-more.bin')).toEqual({
    kind: 'refused',
    type: 'urn:openknowledge:error:rate-limited',
    capScope: 'member',
    agentHolds: 2,
  });
});

test('an agent hold is discarded at its own shorter limit', async () => {
  const { clock, uploads, started } = rig();
  const held = await started('held.bin', { agentHold: true });
  const plain = await started('plain.bin');

  clock.at += CLOUD_UPLOAD_AGENT_HOLD_MS - 1;
  expect(await uploads.get(CALLER, held, READS)).toMatchObject({
    kind: 'ok',
    value: { status: 'uploading' },
  });
  clock.at += 1;
  expect(await uploads.get(CALLER, held, READS)).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:upload-not-found',
  });
  expect(await uploads.get(CALLER, plain, READS)).toMatchObject({
    kind: 'ok',
    value: { status: 'uploading' },
  });
});

test('a complete repeated after the brain indexes the file answers the one copy already stored', async () => {
  const { contentDir, uploadStagingDir, indexed, uploads, started, sendPart } = rig();
  const uploadId = await started('slow.bin');
  await sendPart(uploadId);
  indexed.yes = false;

  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:concurrent-operation',
    retryAfterSeconds: expect.any(Number),
  });
  expect(readFileSync(join(contentDir, 'slow.bin'))).toEqual(BYTES);

  const other = Buffer.from(BYTES).reverse();
  const refusedWhileIndexing = {
    putPart: await uploads.putPart(
      uploadId,
      1,
      { length: other.byteLength, sha256: createHash('sha256').update(other).digest('hex') },
      Readable.from([other]),
    ),
    end: uploads.end(CALLER, uploadId),
    discard: uploads.discard(CALLER, uploadId),
  };
  const indexing = {
    kind: 'refused',
    type: 'urn:openknowledge:error:concurrent-operation',
    retryAfterSeconds: expect.any(Number),
  };
  expect(refusedWhileIndexing).toMatchObject({
    putPart: indexing,
    end: indexing,
    discard: indexing,
  });
  expect(readdirSync(uploadStagingDir)).toEqual([]);

  indexed.yes = true;
  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    kind: 'ok',
    value: {
      status: 'complete',
      result: {
        kind: 'asset',
        asset: { id: `${ASSET_ID_PREFIX}slow.bin`, path: 'slow.bin' },
        storedEtag: formatUploadEtag({ kind: 'sha256', value: SHA256 }),
        deduped: false,
      },
    },
  });
  expect(readdirSync(contentDir)).toEqual(['slow.bin']);
});

test('a stored file the brain never indexes holds no open slot and is not reported as expired', async () => {
  const { clock, indexed, uploads, create, started, sendPart } = rig();
  const uploadId = await started('slow.bin');
  await sendPart(uploadId);
  indexed.yes = false;
  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    type: 'urn:openknowledge:error:concurrent-operation',
  });

  for (let index = 1; index < CLOUD_UPLOAD_OPEN_PER_MEMBER; index += 1)
    await started(`file-${index}.bin`);
  expect(await create('one-more.bin')).toMatchObject({ kind: 'ok' });

  clock.at += CLOUD_UPLOAD_IDLE_EXPIRY_MS;
  expect(await uploads.get(CALLER, uploadId, READS)).toEqual({
    kind: 'refused',
    type: 'urn:openknowledge:error:upload-not-found',
  });
});

test('a Markdown name the catalog holds no page for is never answered as a page', async () => {
  const { contentDir, indexed, uploads, create, started, sendPart } = rig();
  const uploadId = await started('notes.md');
  await sendPart(uploadId);
  indexed.yes = false;

  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:concurrent-operation',
  });
  expect(readFileSync(join(contentDir, 'notes.md'))).toEqual(BYTES);
  expect(await create('notes.md', { sha256: SHA256 })).toMatchObject({
    kind: 'ok',
    value: { kind: 'upload' },
  });

  indexed.yes = true;
  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    kind: 'ok',
    value: {
      result: { kind: 'asset', asset: { id: `${ASSET_ID_PREFIX}notes.md`, path: 'notes.md' } },
    },
  });
});

async function replacedAheadOfItsCatalogEntry() {
  const setup = rig();
  const { contentDir, uploads, started, sendPart } = setup;
  const first = await started('chart.bin');
  await sendPart(first);
  expect(await uploads.complete(CALLER, first, READS)).toMatchObject({ kind: 'ok' });

  const uploadId = await started('chart.bin', {
    target: { kind: 'replace', assetId: `${ASSET_ID_PREFIX}chart.bin`, ifMatch: etagOf(SHA256) },
    size: OTHER_BYTES.byteLength,
  });
  expect(
    await uploads.putPart(
      uploadId,
      1,
      { length: OTHER_BYTES.byteLength, sha256: OTHER_SHA256 },
      Readable.from([OTHER_BYTES]),
    ),
  ).toMatchObject({ kind: 'ok' });
  expect(await uploads.complete(CALLER, uploadId, READS)).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:concurrent-operation',
    retryAfterSeconds: expect.any(Number),
  });
  expect(readFileSync(join(contentDir, 'chart.bin'))).toEqual(OTHER_BYTES);
  return { ...setup, uploadId };
}

test('a replace completed before the catalog holds the new version answers once it does', async () => {
  const { uploads, uploadId } = await replacedAheadOfItsCatalogEntry();

  expect(await uploads.complete(CALLER, uploadId, readsHolding(OTHER_SHA256))).toMatchObject({
    kind: 'ok',
    value: {
      status: 'complete',
      result: {
        kind: 'asset',
        asset: { id: `${ASSET_ID_PREFIX}chart.bin`, etag: etagOf(OTHER_SHA256) },
        storedEtag: etagOf(OTHER_SHA256),
        deduped: false,
      },
    },
  });
});

test('a replace whose file changes again before the catalog holds it answers the later version the catalog then holds', async () => {
  const { contentDir, uploads, uploadId } = await replacedAheadOfItsCatalogEntry();
  const later = Buffer.from('a later version');
  const laterSha256 = createHash('sha256').update(later).digest('hex');
  writeFileSync(join(contentDir, 'chart.bin'), later);

  expect(await uploads.complete(CALLER, uploadId, readsHolding(laterSha256))).toMatchObject({
    kind: 'ok',
    value: {
      status: 'complete',
      result: {
        kind: 'asset',
        asset: { etag: etagOf(laterSha256) },
        storedEtag: etagOf(OTHER_SHA256),
      },
    },
  });
});

test('the same bytes at a name whose catalog entry holds another version are refused for a retry, not stored again', async () => {
  const { contentDir, uploads } = rig();
  writeFileSync(join(contentDir, 'chart.bin'), OTHER_BYTES);
  const reuse = (reads: UploadedItemReads) =>
    uploads.create(
      CALLER,
      {
        target: { kind: 'new', name: 'chart.bin' },
        size: OTHER_BYTES.byteLength,
        sha256: OTHER_SHA256,
      },
      reads,
    );

  expect(await reuse(readsHolding(OTHER_SHA256))).toMatchObject({
    kind: 'ok',
    value: {
      kind: 'existing_asset',
      asset: { id: `${ASSET_ID_PREFIX}chart.bin`, etag: etagOf(OTHER_SHA256) },
    },
  });
  expect(await reuse(READS)).toMatchObject({
    kind: 'refused',
    type: 'urn:openknowledge:error:concurrent-operation',
    retryAfterSeconds: expect.any(Number),
  });
});

test('a part the staging folder cannot take is refused while the rest of its body is still to come', async () => {
  const { uploadStagingDir, uploads, started } = rig();
  const uploadId = await started('stalled.bin');
  const body = new Readable({ read: () => undefined });
  onTestFinished(() => void body.destroy());
  body.push(BYTES.subarray(0, 4));

  const answer = uploads.putPart(uploadId, 1, { length: BYTES.byteLength, sha256: SHA256 }, body);
  rmSync(uploadStagingDir, { recursive: true });
  expect(await answer).toEqual({
    kind: 'refused',
    type: 'urn:openknowledge:error:storage-error',
  });
  expect(body.destroyed).toBe(false);

  const drained = once(body, 'end');
  body.push(BYTES.subarray(4));
  body.push(null);
  await drained;
});

test('a name taken outside before complete moves the upload past a name another open upload holds', async () => {
  const { contentDir, uploads, started, sendPart } = rig();
  const exact = (name: string) => ({ target: { kind: 'new', name, naming: 'exact' } }) as const;
  const first = await started('photo.png');
  const second = await started('photo-1.png', exact('photo-1.png'));
  await sendPart(first);
  await sendPart(second);
  writeFileSync(join(contentDir, 'photo.png'), 'written outside');

  expect(await uploads.complete(CALLER, first, READS)).toMatchObject({
    kind: 'ok',
    value: { path: 'photo-2.png' },
  });
  expect(await uploads.complete(CALLER, second, READS)).toMatchObject({
    kind: 'ok',
    value: { path: 'photo-1.png' },
  });
});

test('an exact name an outside write takes in another letter case before complete answers case-clash', async () => {
  const { contentDir, uploads, started, sendPart } = rig();
  const uploadId = await started('logo.png', {
    target: { kind: 'new', name: 'logo.png', naming: 'exact' },
  });
  await sendPart(uploadId);
  writeFileSync(join(contentDir, 'Logo.png'), 'written outside');

  expect(await uploads.complete(CALLER, uploadId, READS)).toEqual({
    kind: 'refused',
    type: 'urn:openknowledge:error:asset-name-refused',
    nameReason: 'case-clash',
    clashesWith: 'Logo.png',
  });
});
