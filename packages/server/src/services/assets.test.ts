import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { filesystemIdentity } from '@inkeep/openknowledge-core/server';
import type { UploadIntake } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { isPathAlwaysWithheld } from '../content-filter.ts';
import { SymlinkEscapeError } from '../fs-safety.ts';
import type { HostNameRules } from '../storage/asset-naming-policy.ts';
import {
  delegatingAssetStore,
  type RecordingAssetStore,
  recordingAssetStore,
} from '../storage/asset-store-fakes.test-helper.ts';
import { LocalAssetStore } from '../storage/local-asset-store.ts';
import type { AssetPutRefusal, AssetStore } from '../storage/providers.ts';
import { createAssetService } from './assets.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAABJRElEQrkJggg==',
  'base64',
);

describe('asset upload policy over the store contract', () => {
  let tmpDir: string;
  let contentDir: string;
  let stagingDir: string;
  let seq = 0;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'asset-policy-'));
    contentDir = join(tmpDir, 'content');
    stagingDir = join(tmpDir, 'staging');
    mkdirSync(join(contentDir, 'docs'), { recursive: true });
    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(join(contentDir, 'docs', 'guide.md'), '# Guide');
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function stageBytes(contents: string): { tempPath: string; sha: string; byteLength: number } {
    seq += 1;
    const tempPath = join(stagingDir, `upload-${seq}`);
    const bytes = Buffer.from(contents);
    writeFileSync(tempPath, bytes);
    return {
      tempPath,
      sha: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
    };
  }

  function serviceOver(store: AssetStore, hostNameRules: HostNameRules = 'posix') {
    return createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir: stagingDir,
      getAssetStore: () => store,
      isPathWithheldFromReads: () => false,
      getAttachmentFolderPath: () => './',
      hostNameRules,
    });
  }

  function upload(
    store: AssetStore,
    filename: string,
    contents: string,
    hostNameRules: HostNameRules = 'posix',
  ) {
    const staged = stageBytes(contents);
    return serviceOver(store, hostNameRules)
      .storeUpload({
        ...staged,
        filename,
        parentDocName: 'docs/guide.md',
        placement: undefined,
      })
      .then((outcome) => ({ outcome, tempPath: staged.tempPath }));
  }

  function seedCollisions(stem: string, ext: string, count: number): void {
    writeFileSync(join(contentDir, 'docs', `${stem}${ext}`), 'taken');
    for (let i = 1; i < count; i++) {
      writeFileSync(join(contentDir, 'docs', `${stem}-${i}${ext}`), `taken-${i}`);
    }
  }

  function refusingStore(reason: AssetPutRefusal): RecordingAssetStore {
    return recordingAssetStore(() => ({ ok: false, reason }));
  }

  test('an upload with no name collision lands under its sanitized name', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    const { outcome, tempPath } = await upload(store, 'photo.png', 'first payload');

    expect(outcome).toMatchObject({ ok: true, src: 'photo.png', path: 'docs/photo.png' });
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('first payload');
    expect(existsSync(tempPath)).toBe(false);
  });

  test.each([
    ['a folder that climbs out of the content folder', '../outside', './'],
    ['an attachment folder setting with an unknown variable', undefined, './{{FILENAME}}'],
  ])(
    '%s is refused before anything lands, and the staged file is removed',
    async (_label, folder, attachmentFolderPath) => {
      const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
      const staged = stageBytes('unplaced payload');
      const outcome = await createAssetService({
        contentDir,
        documentAt: () => true,
        uploadStagingDir: stagingDir,
        getAssetStore: () => store,
        isPathWithheldFromReads: () => false,
        getAttachmentFolderPath: async () => attachmentFolderPath,
      }).storeUpload({
        ...staged,
        filename: 'photo.png',
        parentDocName: 'docs/guide',
        placement: undefined,
        ...(folder === undefined ? {} : { folder }),
      });

      expect(outcome).toMatchObject({ ok: false, kind: 'path-escape' });
      expect(readdirSync(contentDir)).toEqual(['docs']);
      expect(readdirSync(join(contentDir, 'docs'))).toEqual(['guide.md']);
      expect(readdirSync(tmpDir).sort()).toEqual(['content', 'staging']);
      expect(existsSync(staged.tempPath)).toBe(false);
    },
  );

  test.each([
    ['./{{filename}}.assets', 'docs/Meeting.MD', 'docs/Meeting.assets'],
    ['/uploads/{{filename}}', 'docs/meeting.md', 'uploads/meeting'],
  ])(
    'the setting %j places an upload for the page %j in %j',
    async (attachmentFolderPath, parentDocName, folder) => {
      const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
      const staged = stageBytes('placed payload');
      const outcome = await createAssetService({
        contentDir,
        documentAt: () => true,
        uploadStagingDir: stagingDir,
        getAssetStore: () => store,
        isPathWithheldFromReads: () => false,
        getAttachmentFolderPath: async () => attachmentFolderPath,
      }).storeUpload({
        ...staged,
        filename: 'photo.png',
        parentDocName,
        placement: undefined,
      });

      expect(outcome).toMatchObject({ ok: true, path: `${folder}/photo.png` });
      expect(readFileSync(join(contentDir, folder, 'photo.png')).toString()).toBe('placed payload');
    },
  );

  test.each([
    ['a Windows reserved device name', 'CON.png', 'reserved-name'],
    ['a trailing space', 'photo.png ', 'trailing-space'],
  ])('%s is refused by the shared policy, and nothing lands', async (_label, filename, reason) => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    const { outcome, tempPath } = await upload(store, filename, 'refused payload');

    expect(outcome).toMatchObject({ ok: false, kind: 'name-refused', reason });
    expect(readdirSync(join(contentDir, 'docs'))).toEqual(['guide.md']);
    expect(existsSync(tempPath)).toBe(false);
  });

  test.each(['COM0.png', 'LPT0.txt', 'COM¹.png', 'con .txt'])(
    '%s, a name a Mac holds, lands on a POSIX host and is refused on a Windows host',
    async (filename) => {
      const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
      const windows = await upload(store, filename, 'windows payload', 'windows');
      expect(windows.outcome).toMatchObject({
        ok: false,
        kind: 'name-refused',
        reason: 'reserved-name',
      });
      expect(readdirSync(join(contentDir, 'docs'))).toEqual(['guide.md']);

      const posix = await upload(store, filename, 'posix payload');
      expect(posix.outcome).toMatchObject({ ok: true, src: filename, path: `docs/${filename}` });
      expect(readFileSync(join(contentDir, 'docs', filename)).toString()).toBe('posix payload');
    },
  );

  test('a sibling that differs only in case collides through the policy fold, not the filesystem', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'photo.png'), 'taken');

    const { outcome } = await upload(store, 'Photo.png', 'new payload');

    expect(outcome).toMatchObject({ ok: true, src: 'Photo-1.png', path: 'docs/Photo-1.png' });
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('taken');
  });

  test('a sibling that differs only in Unicode case collides through the policy fold', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'café.png'), 'taken');

    const { outcome } = await upload(store, 'CAFÉ.png', 'new payload');

    expect(outcome).toMatchObject({ ok: true, src: 'CAFÉ-1.png' });
    expect(readFileSync(join(contentDir, 'docs', 'café.png')).toString()).toBe('taken');
  });

  test('a name colliding with a document in the same folder walks the suffix', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });

    const { outcome } = await upload(store, 'guide.md', 'a markdown attachment');

    expect(outcome).toMatchObject({ ok: true, src: 'guide-1.md' });
    expect(readFileSync(join(contentDir, 'docs', 'guide.md')).toString()).toBe('# Guide');
  });

  test('one collision walks to the -1 suffix', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    seedCollisions('photo', '.png', 1);

    const { outcome, tempPath } = await upload(store, 'photo.png', 'new payload');

    expect(outcome).toMatchObject({ ok: true, src: 'photo-1.png', path: 'docs/photo-1.png' });
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('taken');
    expect(readFileSync(join(contentDir, 'docs', 'photo-1.png')).toString()).toBe('new payload');
    expect(existsSync(tempPath)).toBe(false);
  });

  test('fifty collisions walk to the -50 suffix', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    seedCollisions('photo', '.png', 50);

    const { outcome } = await upload(store, 'photo.png', 'winner');

    expect(outcome).toMatchObject({ ok: true, src: 'photo-50.png' });
    expect(readFileSync(join(contentDir, 'docs', 'photo-50.png')).toString()).toBe('winner');
  });

  test('ninety-nine collisions still land in the last slot', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    seedCollisions('photo', '.png', 99);

    const { outcome } = await upload(store, 'photo.png', 'last slot');

    expect(outcome).toMatchObject({ ok: true, src: 'photo-99.png' });
    expect(readFileSync(join(contentDir, 'docs', 'photo-99.png')).toString()).toBe('last slot');
  });

  test('one hundred collisions exhaust the walk, write nothing and drop the staged file', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    seedCollisions('photo', '.png', 100);

    const { outcome, tempPath } = await upload(store, 'photo.png', 'doomed');

    expect(outcome).toMatchObject({
      ok: false,
      kind: 'write-failed',
      reason: 'urn:openknowledge:error:collision-exhaustion',
      filename: 'photo.png',
    });
    expect(existsSync(join(contentDir, 'docs', 'photo-100.png'))).toBe(false);
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('taken');
    expect(existsSync(tempPath)).toBe(false);
  });

  test('an extension-less name keeps its stem when it collides', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });

    const first = await upload(store, 'README', 'original');
    expect(first.outcome).toMatchObject({ ok: true, src: 'README' });

    const second = await upload(store, 'README', 'different bytes');
    expect(second.outcome).toMatchObject({ ok: true, src: 'README-1' });
  });

  test('the walk asks the store for every suffix in order before giving up', async () => {
    const store = refusingStore('exists');

    const { outcome } = await upload(store, 'photo.png', 'doomed');

    expect(outcome).toMatchObject({ reason: 'urn:openknowledge:error:collision-exhaustion' });
    expect(store.requested).toHaveLength(100);
    expect(store.requested[0]).toBe('docs/photo.png');
    expect(store.requested[1]).toBe('docs/photo-1.png');
    expect(store.requested.at(-1)).toBe('docs/photo-99.png');
  });

  test('the walk hands the store a restartable source carrying the staged temp path', async () => {
    const store = recordingAssetStore(() => ({ ok: true }));

    const { outcome, tempPath } = await upload(store, 'photo.png', 'payload bytes');

    expect(outcome.ok).toBe(true);
    expect(store.sources).toHaveLength(1);
    expect(store.sources[0]).toMatchObject({
      kind: 'restartable',
      tempPath,
      byteLength: Buffer.byteLength('payload bytes'),
      contentType: 'image/png',
      sha256: createHash('sha256').update('payload bytes').digest('hex'),
    });
  });

  test.each([
    ['storage-full', 'urn:openknowledge:error:storage-full'],
    ['storage-readonly', 'urn:openknowledge:error:storage-readonly'],
    ['storage-error', 'urn:openknowledge:error:storage-error'],
    ['invalid-path', 'urn:openknowledge:error:storage-error'],
    ['too-large', 'urn:openknowledge:error:payload-too-large'],
    ['rate-limited', 'urn:openknowledge:error:rate-limited'],
    ['content-mismatch', 'urn:openknowledge:error:content-mismatch'],
  ] as const)('a %s put refusal stops the walk and surfaces %s', async (refusal, reason) => {
    const store = refusingStore(refusal);

    const { outcome, tempPath } = await upload(store, 'photo.png', 'doomed');

    expect(outcome).toMatchObject({ ok: false, kind: 'write-failed', reason });
    expect(store.requested).toEqual(['docs/photo.png']);
    expect(existsSync(tempPath)).toBe(false);
  });

  test('identical bytes under a different name in the same directory become their own file', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    await upload(store, 'photo.png', 'shared payload');

    const { outcome, tempPath } = await upload(store, 'other.png', 'shared payload');

    expect(outcome).toMatchObject({
      ok: true,
      src: 'other.png',
      path: 'docs/other.png',
      deduped: false,
    });
    expect(readFileSync(join(contentDir, 'docs', 'other.png')).toString()).toBe('shared payload');
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('shared payload');
    const photo = statSync(join(contentDir, 'docs', 'photo.png'));
    const other = statSync(join(contentDir, 'docs', 'other.png'));
    expect(other.ino).not.toBe(photo.ino);
    expect(other.nlink).toBe(1);
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual([
      'guide.md',
      'other.png',
      'photo.png',
    ]);
    expect(existsSync(tempPath)).toBe(false);
  });

  test('a store without a by-name hash read cannot confirm the exact name, so a re-upload walks the suffix', async () => {
    const local = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    const hashless = delegatingAssetStore(local);

    await upload(hashless, 'photo.png', 'shared payload');
    const { outcome } = await upload(hashless, 'photo.png', 'shared payload');

    expect(hashless.readSha256).toBeUndefined();
    expect(outcome).toMatchObject({ ok: true, src: 'photo-1.png', deduped: false });
    expect(readFileSync(join(contentDir, 'docs', 'photo-1.png')).toString()).toBe('shared payload');
  });

  test('the same bytes uploaded twice under one name write nothing the second time', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    await upload(store, 'photo.png', 'shared payload');
    const before = statSync(join(contentDir, 'docs', 'photo.png'));

    const { outcome, tempPath } = await upload(store, 'photo.png', 'shared payload');

    expect(outcome).toMatchObject({
      ok: true,
      src: 'photo.png',
      path: 'docs/photo.png',
      deduped: true,
      mime: null,
    });
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual(['guide.md', 'photo.png']);
    expect(statSync(join(contentDir, 'docs', 'photo.png')).ino).toBe(before.ino);
    expect(existsSync(tempPath)).toBe(false);
  });

  test('the exact name matches its occupant through the policy fold', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'photo.png'), 'shared payload');

    const { outcome } = await upload(store, 'Photo.png', 'shared payload');

    expect(outcome).toMatchObject({
      ok: true,
      src: 'photo.png',
      path: 'docs/photo.png',
      deduped: true,
    });
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual(['guide.md', 'photo.png']);
  });

  test('a re-upload of the second of two equal-bytes names answers at its own name', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'a.png'), 'shared payload');
    writeFileSync(join(contentDir, 'docs', 'b.png'), 'shared payload');

    const { outcome } = await upload(store, 'b.png', 'shared payload');

    expect(outcome).toMatchObject({ ok: true, src: 'b.png', path: 'docs/b.png', deduped: true });
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual(['a.png', 'b.png', 'guide.md']);
  });

  test('the exact name holding other bytes keeps the suffix walk', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'photo.png'), 'original payload');

    const { outcome } = await upload(store, 'photo.png', 'replacement bytes');

    expect(outcome).toMatchObject({
      ok: true,
      src: 'photo-1.png',
      path: 'docs/photo-1.png',
      deduped: false,
    });
    expect(readFileSync(join(contentDir, 'docs', 'photo.png')).toString()).toBe('original payload');
  });

  test('a same-size occupant with other bytes at the exact name keeps the suffix walk', async () => {
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    writeFileSync(join(contentDir, 'docs', 'photo.png'), 'payload-A');

    const { outcome } = await upload(store, 'photo.png', 'payload-B');

    expect(outcome).toMatchObject({ ok: true, src: 'photo-1.png', deduped: false });
  });
});

describe('a generic clipboard name takes a pasted name only from a clipboard paste', () => {
  const PASTED_AT = new Date('2026-10-07T12:34:56.000Z');
  const OTHER_PNG = Buffer.concat([PNG, Buffer.from([0])]);
  let tmpDir: string;
  let contentDir: string;
  let seq = 0;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PASTED_AT);
    tmpDir = await mkdtemp(join(tmpdir(), 'asset-paste-'));
    contentDir = join(tmpDir, 'content');
    mkdirSync(join(contentDir, 'docs'), { recursive: true });
    mkdirSync(join(tmpDir, 'staging'), { recursive: true });
    writeFileSync(join(contentDir, 'docs', 'guide.md'), '# Guide');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function store(
    filename: string,
    intake?: Extract<UploadIntake, 'clipboard_paste'>,
    bytes: Buffer = PNG,
  ) {
    seq += 1;
    const uploadStagingDir = join(tmpDir, 'staging');
    const tempPath = join(uploadStagingDir, `paste-${seq}`);
    writeFileSync(tempPath, bytes);
    const assetStore = new LocalAssetStore({ contentDir, uploadStagingDir });
    return createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => assetStore,
      isPathWithheldFromReads: () => false,
      getAttachmentFolderPath: () => './',
      hostNameRules: 'posix',
    }).storeUpload({
      tempPath,
      sha: createHash('sha256').update(bytes).digest('hex'),
      byteLength: bytes.byteLength,
      filename,
      parentDocName: 'docs/guide.md',
      placement: undefined,
      intake,
    });
  }

  test.each(['image.png', 'upload', '', 'Clipboard 2026.png', 'untitled design.png'])(
    'two same-bytes pastes named %j in one second make two files',
    async (filename) => {
      const first = await store(filename, 'clipboard_paste');
      const second = await store(filename, 'clipboard_paste');

      expect(first).toMatchObject({
        ok: true,
        src: 'pasted-20261007-123456.png',
        deduped: false,
      });
      expect(second).toMatchObject({
        ok: true,
        src: 'pasted-20261007-123456-1.png',
        deduped: false,
      });
      expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual([
        'guide.md',
        'pasted-20261007-123456-1.png',
        'pasted-20261007-123456.png',
      ]);
    },
  );

  test.each([
    ['image.png', 'image.png'],
    ['upload', 'upload'],
    ['', 'upload'],
    ['Clipboard 2026.png', 'Clipboard 2026.png'],
    ['untitled design.png', 'untitled design.png'],
  ] as const)('an upload named %j with no intake keeps the name %j', async (filename, kept) => {
    const outcome = await store(filename);

    expect(outcome).toMatchObject({ ok: true, src: kept, path: `docs/${kept}`, deduped: false });
    expect(readFileSync(join(contentDir, 'docs', kept))).toEqual(PNG);
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual(['guide.md', kept].sort());
  });

  test('the same bytes uploaded again under a generic name dedupe to the file already there', async () => {
    await store('image.png');
    const before = statSync(join(contentDir, 'docs', 'image.png'));

    const again = await store('image.png');

    expect(again).toMatchObject({
      ok: true,
      src: 'image.png',
      path: 'docs/image.png',
      deduped: true,
    });
    expect(readdirSync(join(contentDir, 'docs')).sort()).toEqual(['guide.md', 'image.png']);
    expect(statSync(join(contentDir, 'docs', 'image.png')).ino).toBe(before.ino);
  });

  test('other bytes uploaded under a taken generic name take the next suffix and leave the first file alone', async () => {
    await store('image.png');

    const other = await store('image.png', undefined, OTHER_PNG);

    expect(other).toMatchObject({
      ok: true,
      src: 'image-1.png',
      path: 'docs/image-1.png',
      deduped: false,
    });
    expect(readFileSync(join(contentDir, 'docs', 'image.png'))).toEqual(PNG);
    expect(readFileSync(join(contentDir, 'docs', 'image-1.png'))).toEqual(OTHER_PNG);
  });

  test('a generic name ending in a space is refused unless it came from a paste', async () => {
    const refused = await store('Untitled ');
    expect(refused).toMatchObject({ ok: false, kind: 'name-refused', reason: 'trailing-space' });
    expect(readdirSync(join(contentDir, 'docs'))).toEqual(['guide.md']);

    const pasted = await store('Untitled ', 'clipboard_paste');
    expect(pasted).toMatchObject({ ok: true, src: 'pasted-20261007-123456.png' });
  });
});

describe.skipIf(process.platform === 'win32')(
  'policy and store answer one separator grammar for the same client path',
  () => {
    const LITERAL_BYTES = Buffer.alloc(500, 'L');
    const NESTED_BYTES = Buffer.alloc(600, 'N');
    let tmpDir: string;
    let contentDir: string;
    let stagingDir: string;
    let store: LocalAssetStore;

    beforeEach(async () => {
      tmpDir = await mkdtemp(join(tmpdir(), 'asset-grammar-'));
      contentDir = join(tmpDir, 'content');
      stagingDir = join(tmpDir, 'staging');
      mkdirSync(join(contentDir, 'docs', 'a'), { recursive: true });
      mkdirSync(stagingDir, { recursive: true });
      writeFileSync(join(contentDir, 'docs', 'a\\b.png'), LITERAL_BYTES);
      writeFileSync(join(contentDir, 'docs', 'a', 'b.png'), NESTED_BYTES);
      store = new LocalAssetStore({ contentDir, uploadStagingDir: stagingDir });
    });

    function grammarService() {
      return createAssetService({
        contentDir,
        documentAt: () => true,
        uploadStagingDir: stagingDir,
        getAssetStore: () => store,
        isPathWithheldFromReads: () => false,
        getAttachmentFolderPath: () => './',
      });
    }

    afterEach(async () => {
      await rm(tmpDir, { recursive: true, force: true });
    });

    test('a backslash-bearing name resolves to the same literal file on both gates', async () => {
      const service = grammarService();

      const resolved = service.resolveServableAsset('docs/a\\b.png');
      const got = await store.get('docs/a\\b.png');

      expect(resolved).toMatchObject({ ok: true, asset: { relativePath: 'docs/a\\b.png' } });
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.path).toBe('docs/a\\b.png');
      expect(got.byteLength).toBe(LITERAL_BYTES.length);
    });

    test('neither gate admits a sibling whose backslash name spells the root prefix', async () => {
      const outOfRoot = Buffer.from('bytes that live beside the content root');
      writeFileSync(join(tmpDir, 'content\\evil.png'), outOfRoot);
      symlinkSync(join(tmpDir, 'content\\evil.png'), join(contentDir, 'evil.png'));
      const service = grammarService();

      expect(service.resolveServableAsset('evil.png')).toEqual({
        ok: false,
        reason: 'invalid-path',
      });
      expect(await store.get('evil.png')).toEqual({ ok: false, reason: 'invalid-path' });
      expect(readFileSync(join(tmpDir, 'content\\evil.png')).equals(outOfRoot)).toBe(true);
    });

    const BACKSLASH_DIR = 'a\\-b';
    const UPLOAD_BYTES = Buffer.from('bytes uploaded beside a backslash-named document');

    function seedBackslashFolder(): void {
      mkdirSync(join(contentDir, 'docs', BACKSLASH_DIR), { recursive: true });
      writeFileSync(join(contentDir, 'docs', BACKSLASH_DIR, 'guide.md'), '# Guide');
    }

    function uploadBeside(label: string) {
      const tempPath = join(stagingDir, `grammar-upload-${label}`);
      writeFileSync(tempPath, UPLOAD_BYTES);
      return grammarService().storeUpload({
        tempPath,
        sha: createHash('sha256').update(UPLOAD_BYTES).digest('hex'),
        byteLength: UPLOAD_BYTES.byteLength,
        filename: 'photo.png',
        parentDocName: `docs/${BACKSLASH_DIR}/guide.md`,
        placement: undefined,
      });
    }

    test('an upload beside a backslash-named folder lands in it and its path names it', async () => {
      seedBackslashFolder();

      const outcome = await uploadBeside('first');

      expect(outcome).toMatchObject({
        ok: true,
        src: 'photo.png',
        path: `docs/${BACKSLASH_DIR}/photo.png`,
      });
      expect(
        readFileSync(join(contentDir, 'docs', BACKSLASH_DIR, 'photo.png')).equals(UPLOAD_BYTES),
      ).toBe(true);
      expect(readdirSync(join(contentDir, 'docs', 'a')).sort()).toEqual(['b.png']);
      expect(
        grammarService().resolveServableAsset(`docs/${BACKSLASH_DIR}/photo.png`),
      ).toMatchObject({
        ok: true,
        asset: { relativePath: `docs/${BACKSLASH_DIR}/photo.png` },
      });
    });

    test('a duplicate upload beside that folder dedups onto the same backslash-named path', async () => {
      seedBackslashFolder();
      await uploadBeside('first');

      const second = await uploadBeside('again');

      expect(second).toMatchObject({
        ok: true,
        deduped: true,
        path: `docs/${BACKSLASH_DIR}/photo.png`,
      });
    });

    test('the nested sibling stays reachable only through its own slash-separated name', async () => {
      const service = grammarService();

      const resolved = service.resolveServableAsset('docs/a/b.png');
      const got = await store.get('docs/a/b.png');

      expect(resolved).toMatchObject({ ok: true, asset: { relativePath: 'docs/a/b.png' } });
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.byteLength).toBe(NESTED_BYTES.length);
    });
  },
);

describe('duplicating an asset writes an independent byte copy', () => {
  let tmpDir: string;
  let contentDir: string;
  let uploadStagingDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'asset-duplicate-'));
    contentDir = join(tmpDir, 'content');
    uploadStagingDir = join(tmpDir, 'brain', 'local', 'tmp');
    mkdirSync(join(contentDir, 'img'), { recursive: true });
    writeFileSync(join(contentDir, 'img', 'john.png'), PNG);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  function duplicatorOver(store: AssetStore = localStore()) {
    return createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => store,
      isPathWithheldFromReads: () => false,
    });
  }

  function localStore(): LocalAssetStore {
    return new LocalAssetStore({ contentDir, uploadStagingDir });
  }

  test('a binary asset duplicates to a separate file holding the same bytes', async () => {
    const outcome = await duplicatorOver().duplicateAsset('img/john.png');

    expect(outcome).toEqual({ ok: true, path: 'img/john copy.png' });
    const source = statSync(join(contentDir, 'img', 'john.png'));
    const copy = statSync(join(contentDir, 'img', 'john copy.png'));
    expect(copy.ino).not.toBe(source.ino);
    expect(copy.nlink).toBe(1);
    expect(source.nlink).toBe(1);
    expect(readFileSync(join(contentDir, 'img', 'john copy.png')).equals(PNG)).toBe(true);
  });

  test('each further duplicate takes the next free copy name on the name fold', async () => {
    writeFileSync(join(contentDir, 'img', 'John Copy.PNG'), 'other bytes');
    mkdirSync(join(contentDir, 'img', 'john copy 2.png'));
    const local = localStore();
    const attempted: string[] = [];
    const store = delegatingAssetStore(local, {
      put: (path, source) => {
        attempted.push(path);
        return local.put(path, source);
      },
    });

    const outcome = await duplicatorOver(store).duplicateAsset('img/john.png');

    expect(outcome).toEqual({ ok: true, path: 'img/john copy 3.png' });
    expect(attempted).toEqual(['img/john copy 3.png']);
    expect(readFileSync(join(contentDir, 'img', 'John Copy.PNG')).toString()).toBe('other bytes');
  });

  test('a copy name taken between the listing and the write moves on to the next name', async () => {
    const local = localStore();
    let refusedOnce = false;
    const store = delegatingAssetStore(local, {
      put: async (path, source) => {
        if (!refusedOnce) {
          refusedOnce = true;
          return { ok: false, reason: 'exists' };
        }
        return local.put(path, source);
      },
    });

    const outcome = await duplicatorOver(store).duplicateAsset('img/john.png');

    expect(outcome).toEqual({ ok: true, path: 'img/john copy 2.png' });
    expect(existsSync(join(contentDir, 'img', 'john copy.png'))).toBe(false);
  });

  test('two concurrent duplicates land at two copy names and never overwrite', async () => {
    const service = duplicatorOver();

    const outcomes = await Promise.all([
      service.duplicateAsset('img/john.png'),
      service.duplicateAsset('img/john.png'),
    ]);

    expect(outcomes.map((outcome) => (outcome.ok ? outcome.path : outcome.reason)).sort()).toEqual([
      'img/john copy 2.png',
      'img/john copy.png',
    ]);
    const inodes = ['john.png', 'john copy.png', 'john copy 2.png'].map(
      (name) => statSync(join(contentDir, 'img', name)).ino,
    );
    expect(new Set(inodes).size).toBe(3);
  });

  test('a zero-byte asset duplicates to a zero-byte file', async () => {
    writeFileSync(join(contentDir, 'img', 'empty.png'), Buffer.alloc(0));

    const outcome = await duplicatorOver().duplicateAsset('img/empty.png');

    expect(outcome).toEqual({ ok: true, path: 'img/empty copy.png' });
    expect(statSync(join(contentDir, 'img', 'empty copy.png')).size).toBe(0);
  });

  test.each([
    ['a missing source', 'img/gone.png', 'not-found'],
    ['a folder', 'img', 'type-mismatch'],
  ])('%s is refused and nothing is written', async (_label, path, reason) => {
    const outcome = await duplicatorOver().duplicateAsset(path);

    expect(outcome).toEqual({ ok: false, reason });
    expect(readdirSync(join(contentDir, 'img'))).toEqual(['john.png']);
  });

  test.skipIf(process.platform === 'win32')(
    'a source that resolves outside the content directory answers not-found',
    async () => {
      writeFileSync(join(tmpDir, 'outside.png'), PNG);
      symlinkSync(join(tmpDir, 'outside.png'), join(contentDir, 'img', 'escape.png'));

      const outcome = await duplicatorOver().duplicateAsset('img/escape.png');

      expect(outcome).toEqual({ ok: false, reason: 'not-found' });
      expect(readdirSync(join(contentDir, 'img')).sort()).toEqual(['escape.png', 'john.png']);
    },
  );

  test.skipIf(process.platform === 'win32').each([
    ['a secret-bearing file', '.env'],
    ['an ignored file', 'private/photo.png'],
    ['another file in the content directory', 'docs/photo.png'],
  ])(
    'a source that is a symlink to %s answers not-found and writes nothing',
    async (_label, target) => {
      mkdirSync(join(contentDir, dirname(target)), { recursive: true });
      writeFileSync(join(contentDir, target), 'withheld bytes');
      symlinkSync(join(contentDir, target), join(contentDir, 'img', 'logo.png'));
      const service = createAssetService({
        contentDir,
        documentAt: () => true,
        uploadStagingDir,
        getAssetStore: () => localStore(),
        isPathWithheldFromReads: () => false,
        isPathIgnored: (path) => isPathAlwaysWithheld(path) || path.startsWith('private/'),
      });

      expect(await service.duplicateAsset('img/logo.png')).toEqual({
        ok: false,
        reason: 'not-found',
      });
      expect(readdirSync(join(contentDir, 'img')).sort()).toEqual(['john.png', 'logo.png']);
      expect(stagedFiles()).toEqual([]);
    },
  );

  test('a case-only difference from the stored name duplicates the stored file', async () => {
    const caseInsensitiveFs = existsSync(join(contentDir, 'img', 'JOHN.PNG'));

    const outcome = await duplicatorOver().duplicateAsset('img/John.png');

    if (caseInsensitiveFs) {
      expect(outcome).toEqual({ ok: true, path: 'img/John copy.png' });
      expect(readFileSync(join(contentDir, 'img', 'John copy.png')).equals(PNG)).toBe(true);
    } else {
      expect(outcome).toEqual({ ok: false, reason: 'not-found' });
    }
  });

  test('a case-variant request is refused when the stored name is ignored', async () => {
    writeFileSync(join(contentDir, 'img', 'secret.png'), PNG);
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => localStore(),
      isPathWithheldFromReads: () => false,
      isPathIgnored: (path) => path === 'img/secret.png',
    });

    expect(await service.duplicateAsset('img/Secret.png')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(readdirSync(join(contentDir, 'img')).sort()).toEqual(['john.png', 'secret.png']);
  });

  test('a refused source still answers not-found when releasing its stream fails', async () => {
    const store = delegatingAssetStore(localStore(), {
      get: async () => ({
        ok: true,
        stream: new ReadableStream<Uint8Array>({
          cancel() {
            throw new Error('release failed');
          },
        }),
        byteLength: PNG.byteLength,
        path: '.env',
      }),
    });

    expect(await duplicatorOver(store).duplicateAsset('img/john.png')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(readdirSync(join(contentDir, 'img'))).toEqual(['john.png']);
    expect(stagedFiles()).toEqual([]);
  });

  test('an ignored source answers not-found and an ignored copy name is refused', async () => {
    writeFileSync(join(contentDir, 'img', 'secret.png'), PNG);
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => localStore(),
      isPathWithheldFromReads: () => false,
      isPathIgnored: (path) => path === 'img/secret.png' || path === 'img/john copy.png',
    });

    expect(await service.duplicateAsset('img/secret.png')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(await service.duplicateAsset('img/john.png')).toEqual({
      ok: false,
      reason: 'destination-excluded',
    });
    expect(readdirSync(join(contentDir, 'img')).sort()).toEqual(['john.png', 'secret.png']);
  });

  test('the copy is indexed before the duplicate answers', async () => {
    const indexed: Array<{ relativePath: string; size: number; inode: string }> = [];
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => localStore(),
      isPathWithheldFromReads: () => false,
      mutateFileIndexFileCreate: ({ relativePath, size, inode }) =>
        indexed.push({ relativePath, size, inode }),
    });

    await service.duplicateAsset('img/john.png');

    expect(indexed).toEqual([
      {
        relativePath: 'img/john copy.png',
        size: PNG.byteLength,
        inode: filesystemIdentity(
          statSync(join(contentDir, 'img', 'john copy.png'), { bigint: true }),
        ),
      },
    ]);
  });

  test('a copy removed before its index read-back still answers success', async () => {
    const local = localStore();
    const indexed: string[] = [];
    const store = delegatingAssetStore(local, {
      put: async (path, source) => {
        const placed = await local.put(path, source);
        if (placed.ok) unlinkSync(join(contentDir, path));
        return placed;
      },
    });
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => store,
      isPathWithheldFromReads: () => false,
      mutateFileIndexFileCreate: ({ relativePath }) => indexed.push(relativePath),
    });

    expect(await service.duplicateAsset('img/john.png')).toEqual({
      ok: true,
      path: 'img/john copy.png',
    });
    expect(indexed).toEqual([]);
    expect(stagedFiles()).toEqual([]);
  });

  test('a copy name the content scope refuses answers invalid-path and writes nothing', async () => {
    const service = createAssetService({
      contentDir,
      documentAt: () => true,
      uploadStagingDir,
      getAssetStore: () => localStore(),
      isPathWithheldFromReads: () => false,
      assertContentPath: () => {
        throw new SymlinkEscapeError('symlink cycle in path');
      },
    });

    expect(await service.duplicateAsset('img/john.png')).toEqual({
      ok: false,
      reason: 'invalid-path',
    });
    expect(readdirSync(join(contentDir, 'img'))).toEqual(['john.png']);
    expect(stagedFiles()).toEqual([]);
  });

  test('no staged file is left behind after a duplicate', async () => {
    const duplicator = duplicatorOver();
    expect(await duplicator.duplicateAsset('img/john.png')).toEqual({
      ok: true,
      path: 'img/john copy.png',
    });
    expect(await duplicator.duplicateAsset('img/gone.png')).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(readdirSync(uploadStagingDir)).toEqual([]);
  });

  function stagedFiles(): string[] {
    return existsSync(uploadStagingDir) ? readdirSync(uploadStagingDir) : [];
  }
});
