import { VersionIdSchema } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  decodeArtifactVersionId,
  decodeRenameVersionId,
  decodeSqliteVersionId,
  encodeArtifactVersionId,
  encodeRenameVersionId,
  encodeSqliteVersionId,
} from './version-id.ts';

const UUID = '9d428151-cd9d-4863-96e9-9c2760565891';
const BODY = '4x8a0n3kcx91hsdtcw4xg5cp4h';
const EVENT = `evt_${BODY}`;
const CAPTURE = `cap_${BODY}`;

describe('rename versions', () => {
  test.each([UUID, UUID.toUpperCase(), EVENT, 'imported-event.1', '~event'])(
    'keeps existing tokens for the catalog event %j',
    (eventId) => {
      expect(encodeRenameVersionId(eventId)).toBe(`r.${eventId}`);
      expect(decodeRenameVersionId(`r.${eventId}`)).toBe(eventId);
    },
  );

  test.each(['Imported Rename Event.1', 'line\n'])(
    'round-trips the catalog event %j with a URL-safe token',
    (eventId) => {
      const version = encodeRenameVersionId(eventId);
      expect(version).toMatch(/^r~\./);
      expect(VersionIdSchema.parse(version)).toBe(version);
      expect(decodeRenameVersionId(version)).toBe(eventId);
    },
  );

  test('rejects a malformed encoded token', () => {
    expect(decodeRenameVersionId('r~.invalid')).toBeNull();
  });
});

describe('artifact versions', () => {
  test.each([UUID, UUID.toUpperCase(), CAPTURE, 'Imported Skill Capture.1'])(
    'round-trip the capture %j',
    (captureId) => {
      expect(decodeArtifactVersionId(encodeArtifactVersionId(captureId))).toBe(captureId);
    },
  );

  test('an artifact version is not read as a rename, nor a rename as an artifact version', () => {
    expect(decodeRenameVersionId(encodeArtifactVersionId(CAPTURE))).toBeNull();
    expect(decodeArtifactVersionId(encodeRenameVersionId(EVENT))).toBeNull();
  });
});

describe('editing-period versions keep a uuid epoch', () => {
  test.each([encodeSqliteVersionId(UUID, 3), encodeSqliteVersionId(UUID.toUpperCase(), 3)])(
    '%j decodes to its position',
    (version) => {
      expect(decodeSqliteVersionId(version)).toEqual({
        epoch: version.includes(UUID) ? UUID : UUID.toUpperCase(),
        seq: 3,
      });
    },
  );

  test.each([
    encodeSqliteVersionId(`doc_${BODY}`, 3),
    `v.${encodeSqliteVersionId(UUID, 3)}`,
    encodeRenameVersionId(EVENT),
    encodeArtifactVersionId(CAPTURE),
  ])('%j is not an editing-period version', (version) => {
    expect(decodeSqliteVersionId(version)).toBeNull();
  });
});
