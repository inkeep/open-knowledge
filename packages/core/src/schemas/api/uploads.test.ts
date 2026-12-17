import { describe, expect, test } from 'vitest';
import { resourceIdFromUuid } from '../../resource-ids.ts';
import { ProblemTypeSchema } from './_envelope.ts';
import { DocumentListEntrySchema } from './document-read.ts';
import {
  UPLOAD_PROBLEM_TYPES,
  UploadCompletedSchema,
  UploadCreateAnswerSchema,
  UploadCreatedSchema,
  UploadCreateRequestSchema,
  UploadErrorDataSchema,
  UploadProblemSchema,
  UploadRefreshedSchema,
  UploadSchema,
} from './uploads.ts';

const HEX = 'a'.repeat(64);

const ASSET_UUID = '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e71';
const ASSET_ID = resourceIdFromUuid('asset', ASSET_UUID);

describe('UploadCreateRequestSchema', () => {
  const file = { size: 3, contentType: 'image/png' };
  const accepts = (body: unknown) => UploadCreateRequestSchema.safeParse(body).success;

  test('a new file names itself and its destination inside a new target', () => {
    const request = {
      ...file,
      sha256: HEX,
      target: {
        kind: 'new',
        name: 'clip.png',
        parentDocumentPath: 'notes/index.md',
        placement: 'parent_dir',
        naming: 'paste',
      },
    };
    expect(UploadCreateRequestSchema.parse(request)).toEqual(request);
    expect(accepts({ ...file, target: { kind: 'new', name: 'a.png', folder: 'img' } })).toBe(true);
  });

  test('a new target names its parent page by the full path of a .md or .mdx file', () => {
    const withParent = (parentDocumentPath: string) =>
      accepts({ ...file, target: { kind: 'new', name: 'a.png', parentDocumentPath } });
    expect(withParent('notes/plan.md')).toBe(true);
    expect(withParent('notes/plan.mdx')).toBe(true);
    expect(withParent('Notes/Plan.MD')).toBe(true);
    expect(withParent('notes/plan')).toBe(false);
    expect(withParent('notes/data.csv')).toBe(false);
    expect(withParent('notes/plan.md.bak')).toBe(false);
    expect(withParent('')).toBe(false);
  });

  test('a new target refuses a folder together with a placement', () => {
    expect(
      accepts({
        ...file,
        target: { kind: 'new', name: 'a.png', folder: 'img', placement: 'parent_dir' },
      }),
    ).toBe(false);
  });

  test('a new target says how its stored name is chosen: keep, exact or paste', () => {
    const naming = (value: unknown) =>
      accepts({ ...file, target: { kind: 'new', name: 'a.png', naming: value } });
    expect(naming('keep')).toBe(true);
    expect(naming('exact')).toBe(true);
    expect(naming('paste')).toBe(true);
    expect(naming('clipboard-paste')).toBe(false);
    expect(naming('folder-sync')).toBe(false);
    expect(naming(true)).toBe(false);
  });

  test('a replacement needs the file ID and its exact version, with or without a digest', () => {
    const target = { kind: 'replace', assetId: ASSET_ID, ifMatch: '"Revision-B"' };
    expect(UploadCreateRequestSchema.parse({ ...file, target }).target).toEqual(target);
    expect(accepts({ ...file, target: { ...target, assetId: ASSET_UUID }, sha256: HEX })).toBe(
      true,
    );
    expect(accepts({ ...file, target: { ...target, ifMatch: undefined } })).toBe(false);
    expect(accepts({ ...file, target: { ...target, assetId: undefined } })).toBe(false);
  });

  test('a replacement cannot rename or move the file', () => {
    const target = { kind: 'replace', assetId: ASSET_ID, ifMatch: '"v1"' };
    expect(accepts({ ...file, target: { ...target, name: 'a.png' } })).toBe(false);
    expect(accepts({ ...file, target: { ...target, naming: 'exact' } })).toBe(false);
    expect(accepts({ ...file, target: { ...target, folder: 'img' } })).toBe(false);
  });

  test('a skill file takes its name and folder directly, without placement options', () => {
    const skill = { kind: 'skill_file', name: 'run.sh', folder: '.agents/skills/writer' };
    expect(accepts({ ...file, target: skill })).toBe(true);
    expect(accepts({ ...file, target: { kind: 'skill_file', name: 'run.sh' } })).toBe(false);
    expect(accepts({ ...file, target: { ...skill, naming: 'paste' } })).toBe(false);
    expect(accepts({ ...file, target: { ...skill, placement: 'parent_dir' } })).toBe(false);
    expect(accepts({ ...file, target: { ...skill, parentDocumentPath: 'n.md' } })).toBe(false);
  });

  test('a folder sync target names the operation it stages bytes for', () => {
    const operation = {
      bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01',
      incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02',
      batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
      operationId: 'create-1',
    };
    const staged = { kind: 'folder_sync', name: 'notes.md', operation };
    expect(accepts({ ...file, sha256: HEX, target: staged })).toBe(true);
    expect(accepts({ ...file, sha256: HEX, target: { ...staged, folder: 'notes' } })).toBe(false);
    expect(accepts({ ...file, sha256: HEX, target: { kind: 'folder_sync', name: 'a.md' } })).toBe(
      false,
    );
  });

  test('a new upload refuses ifMatch on the request or the target', () => {
    const target = { kind: 'new', name: 'a.png' };
    expect(accepts({ ...file, target, ifMatch: '"v1"' })).toBe(false);
    expect(accepts({ ...file, target: { ...target, ifMatch: '"v1"' } })).toBe(false);
  });

  test('refuses an unknown target kind', () => {
    expect(accepts({ ...file, target: { kind: 'copy', name: 'a.png' } })).toBe(false);
  });

  test('refuses a negative size and a body with no target', () => {
    const target = { kind: 'new', name: 'a.png' };
    expect(accepts({ ...file, target, size: -1 })).toBe(false);
    expect(accepts(file)).toBe(false);
  });
});

const existingAsset = {
  kind: 'asset',
  id: ASSET_ID,
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e72'),
  path: 'img/a.png',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  size: 3,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  sha256: HEX,
  etag: `"sha256-${HEX}"`,
  executable: false,
  status: 'complete',
  assetReason: null,
};

const existingDocument = {
  kind: 'document',
  id: resourceIdFromUuid('document', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e73'),
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e72'),
  path: 'notes.md',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  title: 'Notes',
  documentType: 'markdown',
  size: 8,
  version: 'e1.2',
  executable: false,
};

const UPLOAD_ID = resourceIdFromUuid('upload', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e6f');

const uploading = {
  brainId: existingDocument.brainId,
  id: UPLOAD_ID,
  status: 'uploading',
  reason: null,
  path: 'attachments/clip.mp4',
  name: 'clip.mp4',
  size: 25,
  mode: 'parts',
  partSize: 10,
  partCount: 3,
  partsReceived: [1],
  maxConcurrentParts: 2,
  expiresAt: '2026-12-05T00:30:00.000Z',
  requestId: null,
  createdBy: { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
  createdAt: '2026-12-05T00:00:00.000Z',
  result: null,
};

describe('UploadSchema', () => {
  test('an upload still receiving parts parses with no result and the parts it has', () => {
    const upload = UploadSchema.parse(uploading);
    expect(upload.status).toBe('uploading');
    expect(upload.partsReceived).toEqual([1]);
    expect(upload.result).toBeNull();
    expect(upload.createdBy).toEqual({
      id: 'usr_1',
      name: 'Ada',
      image: null,
      email: 'ada@example.com',
    });
  });

  test('an upload that ended without completing says why', () => {
    const upload = UploadSchema.parse({
      ...uploading,
      status: 'incomplete',
      reason: 'abandoned',
      requestId: '7d1f8f0e-2b4c-4d8a-9c3e-5f6a7b8c9d0e',
    });
    expect(upload.reason).toBe('abandoned');
    for (const reason of ['failed', 'expired', 'abandoned', null]) {
      expect(UploadSchema.safeParse({ ...uploading, status: 'incomplete', reason }).success).toBe(
        true,
      );
    }
  });

  test('a completed upload carries an asset result or a document result, told apart by kind', () => {
    const file = UploadSchema.parse({
      ...uploading,
      status: 'complete',
      partsReceived: [1, 2, 3],
      result: {
        kind: 'asset',
        asset: { ...existingAsset, sha256: null },
        digest: { kind: 'sha256_parts', value: HEX, partSize: 10 },
        storedEtag: `"sha256-parts-10-${HEX}"`,
        deduped: false,
        storedAssetReason: null,
      },
    });
    expect(file.result?.kind === 'asset' ? file.result.asset : 'document').toEqual({
      ...existingAsset,
      sha256: null,
    });
    expect(file.result?.kind === 'asset' ? file.result.storedAssetReason : 'document').toBeNull();
    const document = UploadSchema.parse({
      ...uploading,
      status: 'complete',
      name: 'notes.md',
      path: 'notes.md',
      result: { kind: 'document', document: existingDocument, deduped: true },
    });
    expect(document.result?.kind === 'document' ? document.result.document : 'asset').toEqual(
      existingDocument,
    );
    expect(
      UploadSchema.safeParse({
        ...uploading,
        status: 'complete',
        result: { kind: 'page', documentPath: 'notes', path: 'notes.md', deduped: true },
      }).success,
    ).toBe(false);
    expect(
      UploadSchema.safeParse({
        ...uploading,
        status: 'complete',
        result: { kind: 'document', document: existingDocument },
      }).success,
    ).toBe(false);
  });

  test('a document result names the document only through its nested document, which is null when it is in the trash or was never recorded', () => {
    const completedWith = (result: Record<string, unknown>) =>
      UploadSchema.safeParse({ ...uploading, status: 'complete', result });
    const unknown = completedWith({ kind: 'document', document: null, deduped: false });
    expect(
      unknown.success && unknown.data.result?.kind === 'document' && unknown.data.result.document,
    ).toBe(null);
    expect(
      completedWith({ kind: 'document', documentName: 'notes', path: 'notes.md', deduped: false })
        .success,
      'the document name and path without the document',
    ).toBe(false);
    expect(
      completedWith({ kind: 'document', document: existingAsset, deduped: false }).success,
      'a document that is not a document',
    ).toBe(false);
  });

  test('an asset result names the stored file only through its nested asset, which is null for a file in the trash', () => {
    const completedWith = (result: Record<string, unknown>) =>
      UploadSchema.safeParse({ ...uploading, status: 'complete', result });
    const facts = {
      kind: 'asset',
      digest: { kind: 'sha256', value: HEX },
      storedEtag: `"sha256-${HEX}"`,
      deduped: false,
      storedAssetReason: null,
    };
    const trashed = completedWith({ ...facts, asset: null });
    expect(
      trashed.success && trashed.data.result?.kind === 'asset' && trashed.data.result.asset,
    ).toBe(null);
    expect(
      completedWith({
        ...facts,
        assetId: ASSET_ID,
        path: 'img/a.png',
        etag: `"sha256-${HEX}"`,
      }).success,
      'the flat summary without the asset',
    ).toBe(false);
    expect(
      completedWith({ ...facts, asset: { ...existingAsset, kind: 'document' } }).success,
      'an asset that is not an asset',
    ).toBe(false);
  });

  test('a state or reason added after this client shipped still parses, while an unknown mode does not', () => {
    const later = UploadSchema.parse({ ...uploading, status: 'paused', reason: 'quota_reached' });
    expect([later.status, later.reason]).toEqual(['paused', 'quota_reached']);
    expect(UploadSchema.safeParse({ ...uploading, mode: 'stream' }).success).toBe(false);
    expect(UploadSchema.safeParse({ ...uploading, status: 7 }).success).toBe(false);
  });

  test('the upload ID is read from id, an older answer that also sends uploadId still reads, and an answer that names it only as uploadId is refused', () => {
    expect(UploadSchema.parse(uploading).id).toBe(UPLOAD_ID);
    expect(UploadSchema.parse({ ...uploading, uploadId: UPLOAD_ID }).id).toBe(UPLOAD_ID);
    const { id, ...withoutId } = uploading;
    expect(UploadSchema.safeParse({ ...withoutId, uploadId: id }).success).toBe(false);
  });

  test('every field is required, so an answer missing any one of them is refused', () => {
    for (const field of Object.keys(uploading)) {
      const { [field as keyof typeof uploading]: _omitted, ...rest } = uploading;
      expect(UploadSchema.safeParse(rest).success, field).toBe(false);
    }
    expect(
      UploadSchema.safeParse({
        ...uploading,
        createdBy: { id: 'usr_1', name: 'Ada', image: null },
      }).success,
    ).toBe(false);
  });

  test('the number of parts to send at the same time is a positive integer', () => {
    expect(UploadSchema.parse({ ...uploading, maxConcurrentParts: 5 }).maxConcurrentParts).toBe(5);
    for (const maxConcurrentParts of [0, -1, 1.5, '2', null]) {
      expect(
        UploadSchema.safeParse({ ...uploading, maxConcurrentParts }).success,
        String(maxConcurrentParts),
      ).toBe(false);
    }
  });

  test('times are RFC 3339 date-times', () => {
    expect(UploadSchema.safeParse({ ...uploading, createdAt: 'yesterday' }).success).toBe(false);
    expect(UploadSchema.safeParse({ ...uploading, expiresAt: 1_764_892_800_000 }).success).toBe(
      false,
    );
  });
});

describe('UploadCompletedSchema', () => {
  const document = {
    kind: 'document',
    document: { ...existingDocument, path: 'notes/clip.md' },
    deduped: false,
  };

  test('a completion answers the upload, complete, with what it published', () => {
    const completed = UploadCompletedSchema.parse({
      ...uploading,
      status: 'complete',
      result: document,
    });
    expect(completed.result).toEqual(document);
  });

  test('a completion with no result, or one not complete, is not a completion', () => {
    expect(
      UploadCompletedSchema.safeParse({ ...uploading, status: 'complete', result: null }).success,
    ).toBe(false);
    expect(UploadCompletedSchema.safeParse({ ...uploading, result: document }).success).toBe(false);
  });
});

describe('upload problems', () => {
  test('every upload problem type is a registered problem type', () => {
    expect(
      UPLOAD_PROBLEM_TYPES.filter((type) => !ProblemTypeSchema.safeParse(type).success),
    ).toEqual([]);
  });

  test('parses the typed extensions a client keys on', () => {
    expect(
      UploadProblemSchema.parse({
        type: 'urn:openknowledge:error:upload-state-conflict',
        title: 'Parts are missing.',
        status: 409,
        missingParts: [2, 5],
      }).missingParts,
    ).toEqual([2, 5]);
    expect(
      UploadProblemSchema.safeParse({
        type: 'urn:openknowledge:error:upload-not-found',
        title: 'Gone.',
        status: 404,
        reason: 'evaporated',
      }).success,
    ).toBe(false);
  });

  test('a quota refusal carries the limit, the bytes in use and the size asked for', () => {
    const quota = {
      type: 'urn:openknowledge:error:storage-quota-exceeded',
      title: 'This project has reached its storage limit.',
      status: 507,
      limitBytes: 100_000_000_000,
      usedBytes: 99_000_000_000,
      requestedBytes: 2_000_000_000,
    } as const;
    expect(UploadProblemSchema.parse(quota)).toMatchObject({
      limitBytes: 100_000_000_000,
      usedBytes: 99_000_000_000,
      requestedBytes: 2_000_000_000,
    });
    expect(UploadProblemSchema.safeParse({ ...quota, usedBytes: -1 }).success).toBe(false);
    expect(UploadProblemSchema.safeParse({ ...quota, requestedBytes: 1.5 }).success).toBe(false);
  });

  test('an answer carrying a cause or reason this client does not know still parses whole', () => {
    const answers = [
      {
        type: 'urn:openknowledge:error:upload-not-found',
        title: 'Gone.',
        status: 404,
        reason: 'discarded',
        discardCause: 'a-cause-added-later',
      },
      {
        type: 'urn:openknowledge:error:concurrent-operation',
        title: 'Busy.',
        status: 409,
        concurrencyReason: 'a-reason-added-later',
      },
      {
        type: 'urn:openknowledge:error:brain-action-credential',
        title: 'Refused.',
        status: 401,
        partTokenReason: 'a-reason-added-later',
      },
      {
        type: 'urn:openknowledge:error:brain-action-permission',
        title: 'Refused.',
        status: 403,
        permission: 'can_archive',
        retryable: false,
      },
      {
        type: 'urn:openknowledge:error:asset-name-refused',
        title: 'Refused.',
        status: 409,
        nameReason: 'a_reason_added_later',
      },
    ] as const;
    for (const answer of answers) {
      expect(UploadProblemSchema.parse(answer)).toEqual(answer);
      const { title: _title, status: _status, ...data } = answer;
      expect(UploadErrorDataSchema.parse(data)).toEqual(data);
    }
  });

  test('a parser without the named causes and reasons still reads answers that carry them', () => {
    const released = UploadProblemSchema.omit({
      discardCause: true,
      concurrencyReason: true,
      partTokenReason: true,
    });
    const answers = [
      {
        type: 'urn:openknowledge:error:upload-not-found',
        title: 'Gone.',
        status: 404,
        reason: 'discarded',
        discardCause: 'upload_refused',
      },
      {
        type: 'urn:openknowledge:error:concurrent-operation',
        title: 'Busy.',
        status: 409,
        concurrencyReason: 'parts_reset',
      },
      {
        type: 'urn:openknowledge:error:brain-action-credential',
        title: 'Refused.',
        status: 401,
        retryable: false,
        partTokenReason: 'superseded',
      },
    ] as const;
    for (const answer of answers) expect(released.parse(answer)).toEqual(answer);
  });
});

describe('listing upload state', () => {
  const asset = {
    kind: 'asset',
    path: 'clip.mp4',
    assetExt: 'mp4',
    referencedBy: [],
  } as const;

  test('a stored file can have a version, a digest or both', () => {
    const etag = '"Revision-B"';
    expect(DocumentListEntrySchema.parse({ ...asset, etag }).etag).toBe(etag);
    expect(DocumentListEntrySchema.parse({ ...asset, sha256: HEX }).sha256).toBe(HEX);
    expect(DocumentListEntrySchema.parse({ ...asset, etag, sha256: HEX })).toMatchObject({
      etag,
      sha256: HEX,
    });
  });

  test('an incomplete upload has neither a version nor a digest', () => {
    const pending = { ...asset, state: 'uploading' };
    expect(DocumentListEntrySchema.parse(pending).state).toBe('uploading');
    expect(DocumentListEntrySchema.safeParse({ ...pending, etag: '"v1"' }).success).toBe(false);
    expect(
      DocumentListEntrySchema.safeParse({ ...asset, state: 'incomplete', sha256: HEX }).success,
    ).toBe(false);
  });

  test('a document cannot carry an upload state', () => {
    expect(
      DocumentListEntrySchema.safeParse({
        kind: 'document',
        documentPath: 'a',
        path: 'a.md',
        state: 'uploading',
      }).success,
    ).toBe(false);
  });
});

describe('UploadCreateAnswerSchema', () => {
  test('a reservation starts in the uploading state without an end reason', () => {
    const reserved = {
      ...uploading,
      kind: 'upload',
      partsReceived: [],
      pageUrl: null,
    };
    expect(UploadCreateAnswerSchema.parse(reserved)).toMatchObject(reserved);
    expect(UploadCreateAnswerSchema.safeParse({ ...reserved, status: 'complete' }).success).toBe(
      false,
    );
    expect(UploadCreateAnswerSchema.safeParse({ ...reserved, reason: 'expired' }).success).toBe(
      false,
    );
  });

  const existingAssetAnswer = {
    kind: 'existing_asset',
    asset: existingAsset,
    uploadId: null,
  };
  const existingDocumentAnswer = { kind: 'existing_document', document: existingDocument };

  test('an existing file names the file only through its nested asset', () => {
    const answer = { ...existingAssetAnswer, requestId: null, pageUrl: null };
    expect(UploadCreateAnswerSchema.parse(answer)).toMatchObject(answer);
    const { asset: _asset, ...withoutAsset } = answer;
    expect(
      UploadCreateAnswerSchema.safeParse({
        ...withoutAsset,
        assetId: ASSET_ID,
        path: 'img/a.png',
        name: 'a.png',
        etag: `"sha256-${HEX}"`,
      }).success,
      'the flat summary without the asset',
    ).toBe(false);
    expect(
      UploadCreateAnswerSchema.safeParse({
        ...answer,
        asset: { ...existingAsset, kind: 'document' },
      }).success,
      'an asset that is not an asset',
    ).toBe(false);
  });

  test('an existing document names the document only through its nested document', () => {
    const answer = { ...existingDocumentAnswer, requestId: null, pageUrl: null };
    expect(UploadCreateAnswerSchema.parse(answer)).toMatchObject(answer);
    expect(
      UploadCreateAnswerSchema.safeParse({
        kind: 'existing_document',
        documentName: 'notes',
        path: 'notes.md',
        requestId: null,
        pageUrl: null,
      }).success,
      'the document name and path without the document',
    ).toBe(false);
  });

  test('an existing file must include uploadId even when it is null', () => {
    const answer = { ...existingAssetAnswer, requestId: null, pageUrl: null };
    expect(UploadCreateAnswerSchema.safeParse({ ...answer, uploadId: undefined }).success).toBe(
      false,
    );
  });

  test('a reserved upload answer without maxConcurrentParts or the pageUrl key is refused', () => {
    const { maxConcurrentParts: _parts, ...withoutParts } = uploading;
    expect(
      UploadCreateAnswerSchema.safeParse({
        ...withoutParts,
        partsReceived: [],
        kind: 'upload',
        pageUrl: null,
      }).success,
      'a reserved upload without maxConcurrentParts',
    ).toBe(false);
    expect(
      UploadCreateAnswerSchema.safeParse({ ...uploading, partsReceived: [], kind: 'upload' })
        .success,
      'a reserved upload without the pageUrl key',
    ).toBe(false);
  });

  const requestId = '260f01c1-c9dd-4ac3-9872-e19df574e387';
  const pageUrl = `https://cloud.example.com/acme/notes/#upload-request=${requestId}`;
  test.each([existingAssetAnswer, existingDocumentAnswer])(
    'an $kind answer declares its upload request link',
    (answer) => {
      const unlinked = { ...answer, requestId: null, pageUrl: null };
      expect(UploadCreateAnswerSchema.parse(unlinked)).toMatchObject(unlinked);
      const linked = { ...answer, requestId, pageUrl };
      expect(UploadCreateAnswerSchema.parse(linked)).toMatchObject(linked);
      expect(UploadCreateAnswerSchema.safeParse({ ...linked, pageUrl: 3 }).success).toBe(false);
      expect(UploadCreateAnswerSchema.safeParse({ ...linked, requestId: 3 }).success).toBe(false);
    },
  );
});

const fieldsBeyondUpload = (shape: Record<string, unknown>) =>
  Object.keys(shape)
    .filter((field) => !Object.hasOwn(UploadSchema.shape, field))
    .sort();

describe('answers that carry an upload with one-time data beside it', () => {
  test('a create answer adds to the upload only its kind, part requests, request link and warnings', () => {
    expect(fieldsBeyondUpload(UploadCreatedSchema.shape)).toEqual([
      'curl',
      'descriptors',
      'kind',
      'pageUrl',
      'powershell',
      'warnings',
    ]);
  });

  test('a refresh answer adds to the upload only its new part requests', () => {
    expect(fieldsBeyondUpload(UploadRefreshedSchema.shape)).toEqual([
      'curl',
      'descriptors',
      'powershell',
    ]);
  });

  test('a refresh answer without its part requests or either command list is refused', () => {
    const refreshed = {
      ...uploading,
      descriptors: [
        {
          method: 'PUT',
          url: 'https://cloud.example.com/v1/brains/p/uploads/u/parts/1',
          headers: {},
          expiresAt: '2026-12-05T00:15:00.000Z',
        },
      ],
      curl: ['curl -T FILE'],
      powershell: ['Invoke-WebRequest'],
    };
    expect(UploadRefreshedSchema.safeParse(refreshed).success).toBe(true);
    for (const field of ['descriptors', 'curl', 'powershell'] as const) {
      const { [field]: _omitted, ...rest } = refreshed;
      expect(UploadRefreshedSchema.safeParse(rest).success, field).toBe(false);
    }
  });
});
