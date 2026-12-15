import { basename } from 'node:path';
import { ATOMIC_TEMP_PATH_RE } from '@inkeep/openknowledge-core/server';
import { describe, expect, test } from 'vitest';
import {
  decodePublication,
  encodePublication,
  equalPublicationBytes,
  equalPublishedFiles,
  publicationArtifactPath,
} from './publication.ts';

function stored(overrides: Record<string, unknown> = {}): Uint8Array {
  return Buffer.from(
    JSON.stringify({
      version: 2,
      id: 'c0dad00d-0000-0000-0000-000000000001',
      seq: 2,
      relPath: 'notes/cafe\u0301.md',
      accountedBytes: null,
      incomingBytes: 'AQI=',
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'prepared',
      holdReason: null,
      ...overrides,
    }),
  );
}

describe('Publication import contract', () => {
  test('a legacy held row imports its effective recovery reason without losing its bytes', () => {
    const record = decodePublication(stored({ phase: 'held', localBytes: 'AwQ=' }));
    expect(record).toMatchObject({
      phase: 'held',
      holdReason: 'recovery-required',
      relPath: 'notes/cafe\u0301.md',
      incomingBytes: new Uint8Array([1, 2]),
      localBytes: new Uint8Array([3, 4]),
      acknowledgedDestination: null,
    });
  });

  test.each([
    { phase: 'published', succeeded: true },
    { phase: 'held', succeeded: false },
  ])('a legacy $phase row imports only its recorded publication proof', ({ phase, succeeded }) => {
    expect(decodePublication(stored({ phase, stagedIdentity: '5:7' })).publicationSucceeded).toBe(
      succeeded,
    );
  });

  test('a record an older version wrote has no short-name flag, a record this version writes keeps it through storage, and any other value fails closed', () => {
    expect(decodePublication(stored())).not.toHaveProperty('shortArtifactNames');
    const current = decodePublication(stored({ shortArtifactNames: true }));
    expect(current.shortArtifactNames).toBe(true);
    expect(decodePublication(encodePublication(current)).shortArtifactNames).toBe(true);
    expect(() => decodePublication(stored({ shortArtifactNames: 'true' }))).toThrow(
      'Invalid publication custody boolean',
    );
  });

  test.each([
    { publicationSucceeded: 'true', stagedIdentity: '5:7', phase: 'held' },
    { publicationSucceeded: true, stagedIdentity: null, phase: 'published' },
    { publicationSucceeded: true, stagedIdentity: '5:7', phase: 'prepared' },
    { publicationSucceeded: true, stagedIdentity: '5:7', phase: 'captured' },
  ])('an unsupported publication receipt fails closed: %j', (overrides) => {
    expect(() => decodePublication(stored(overrides))).toThrow('Invalid publication');
  });

  test.each(['prepared', 'captured', 'published'])(
    'a stored %s row accepts absent displacement and acknowledgment',
    (phase) => {
      expect(decodePublication(stored({ phase }))).toMatchObject({
        phase,
        displacedBytes: null,
        displacedIdentity: null,
        acknowledgedDestination: null,
      });
    },
  );

  test.each([
    'unaccounted-file',
    'destination-recreated',
    'retained-file-changed',
    'recovery-required',
  ])('a held row retains the stored %s reason', (holdReason) => {
    expect(decodePublication(stored({ phase: 'held', holdReason })).holdReason).toBe(holdReason);
  });

  test('a supported reason on a non-held legacy row remains decodable', () => {
    expect(decodePublication(stored({ holdReason: 'destination-recreated' }))).toMatchObject({
      phase: 'prepared',
      holdReason: 'destination-recreated',
    });
  });

  test.each([
    { version: 3 },
    { phase: 'unknown' },
    { holdReason: 'unknown' },
    { incomingBytes: '*' },
  ])('an unsupported stored value fails closed: %j', (overrides) => {
    expect(() => decodePublication(stored(overrides))).toThrow('Invalid publication custody');
  });
});

describe('Publication comparisons', () => {
  test('bytes distinguish absence, empty content and changed content', () => {
    expect(equalPublicationBytes(null, null)).toBe(true);
    expect(equalPublicationBytes(null, new Uint8Array())).toBe(false);
    expect(equalPublicationBytes(new Uint8Array(), null)).toBe(false);
    expect(equalPublicationBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(equalPublicationBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
  });

  test('published file equality requires the whole observation and its bytes', () => {
    const file = {
      fileIdentity: '5:7',
      size: 2,
      mtimeNs: '10',
      ctimeNs: '20',
      bytes: new Uint8Array([1, 2]),
    };
    expect(equalPublishedFiles(null, null)).toBe(true);
    expect(equalPublishedFiles(null, file)).toBe(false);
    expect(equalPublishedFiles(file, null)).toBe(false);
    expect(equalPublishedFiles(file, { ...file, bytes: new Uint8Array([1, 2]) })).toBe(true);
    for (const changed of [
      { ...file, fileIdentity: '5:8' },
      { ...file, size: 3 },
      { ...file, mtimeNs: '11' },
      { ...file, ctimeNs: '21' },
      { ...file, bytes: new Uint8Array([1, 3]) },
    ])
      expect(equalPublishedFiles(file, changed)).toBe(false);
  });
});

const PUBLICATION_ID = 'c0dad00d-0000-0000-0000-000000000001';
const RECORDED_BY_AN_OLDER_VERSION = { id: PUBLICATION_ID };
const RECORDED_NOW = { id: PUBLICATION_ID, shortArtifactNames: true };

describe('Publication artifact names', () => {
  test.each([
    ['note.md', 'stage', `note.md.publication-stage.tmp.${PUBLICATION_ID}`],
    [
      'notes/cafe\u0301.md',
      'capture',
      `notes/cafe\u0301.md.publication-capture.tmp.${PUBLICATION_ID}`,
    ],
    [
      '/folder/caf\u00e9.md',
      'stage',
      `/folder/caf\u00e9.md.publication-stage.tmp.${PUBLICATION_ID}`,
    ],
    ['notes/trip/note.md', 'aside', `notes/trip/note.md.publication-aside.tmp.${PUBLICATION_ID}`],
  ] as const)(
    'a publication an older version recorded keeps its %s %s name, the file name in its original spelling and the id',
    (target, source, expected) => {
      expect(publicationArtifactPath(target, RECORDED_BY_AN_OLDER_VERSION, source)).toBe(expected);
    },
  );

  test.each([
    ['note.md', 'draft', `.ok-1188c3be78790ea6.publication-draft.tmp.${PUBLICATION_ID}`],
    ['note.md', 'stage', `.ok-1188c3be78790ea6.publication-stage.tmp.${PUBLICATION_ID}`],
    ['note.md', 'capture', `.ok-1188c3be78790ea6.publication-capture.tmp.${PUBLICATION_ID}`],
    ['note.md', 'aside', `.ok-1188c3be78790ea6.publication-aside.tmp.${PUBLICATION_ID}`],
    [
      'notes/cafe\u0301.md',
      'capture',
      `notes/.ok-ab50816fe5f58465.publication-capture.tmp.${PUBLICATION_ID}`,
    ],
    [
      '/folder/caf\u00e9.md',
      'capture',
      `/folder/.ok-76610ba5324ebac7.publication-capture.tmp.${PUBLICATION_ID}`,
    ],
    ['A.md', 'capture', `.ok-2d63174e212b2fdb.publication-capture.tmp.${PUBLICATION_ID}`],
    ['a.md', 'capture', `.ok-fecccc97532467ad.publication-capture.tmp.${PUBLICATION_ID}`],
  ] as const)(
    'a publication this version records names its %s %s temporary in the same folder from the first 16 hex digits of the SHA-256 of the file name exactly as recorded, encoded as UTF-8 with no Unicode or case normalization',
    (target, source, expected) => {
      expect(publicationArtifactPath(target, RECORDED_NOW, source)).toBe(expected);
    },
  );

  test.each(['draft', 'stage', 'capture', 'aside'] as const)(
    'a %s temporary this version names is 79 bytes, 81 for a capture, whatever the file is called, and file sync skips it as a temporary',
    (source) => {
      for (const fileName of ['a.md', `${'n'.repeat(252)}.md`, `${'\u6f22'.repeat(252)}.md`]) {
        const name = basename(publicationArtifactPath(`notes/${fileName}`, RECORDED_NOW, source));
        expect(Buffer.byteLength(name, 'utf8')).toBe(source === 'capture' ? 81 : 79);
        expect(ATOMIC_TEMP_PATH_RE.test(name)).toBe(true);
      }
    },
  );

  test('a publication an older version recorded keeps its old name while that name fits in 255 UTF-16 units, and past that gets the short name, where that version could not have written one', () => {
    const fits = `${'n'.repeat(193)}.md`;
    const past = `${'n'.repeat(194)}.md`;
    const fitsInUnitsNotBytes = `${'\u6f22'.repeat(84)}.md`;

    expect(publicationArtifactPath(fits, RECORDED_BY_AN_OLDER_VERSION, 'draft')).toBe(
      `${fits}.publication-draft.tmp.${PUBLICATION_ID}`,
    );
    expect(publicationArtifactPath(past, RECORDED_BY_AN_OLDER_VERSION, 'draft')).toBe(
      publicationArtifactPath(past, RECORDED_NOW, 'draft'),
    );
    expect(
      publicationArtifactPath(fitsInUnitsNotBytes, RECORDED_BY_AN_OLDER_VERSION, 'draft'),
    ).toBe(`${fitsInUnitsNotBytes}.publication-draft.tmp.${PUBLICATION_ID}`);
  });

  test.each(['draft', 'stage', 'capture', 'aside'] as const)(
    'the %s name of a page in a folder is a temporary name that file sync skips, under either naming',
    (source) => {
      for (const publication of [RECORDED_BY_AN_OLDER_VERSION, RECORDED_NOW])
        expect(
          ATOMIC_TEMP_PATH_RE.test(
            publicationArtifactPath('notes/trip/note.md', publication, source),
          ),
        ).toBe(true);
    },
  );
});
