import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isUrlPathSafeVersionId, RollbackRequestSchema } from '@inkeep/openknowledge-core';
import {
  DocumentVersionEntrySchema,
  DocumentVersionSchema,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { SEAM_SERVED_PATHS } from './version-id-enforcement.reads.ts';

const NON_HEX = 'cloud-v1_2026.08~z';

describe('a non-hex version identifier survives every relaxed seam-served layer', () => {
  test('layer 1 — the rollback request schema accepts it', () => {
    expect(RollbackRequestSchema.safeParse({ docName: 'd', version: NON_HEX }).success).toBe(true);
  });

  test('layer 3 — the history-version route format gate accepts it', () => {
    expect(isUrlPathSafeVersionId(NON_HEX)).toBe(true);
  });

  test('layer 3b — the public version read takes it as input and returns it', () => {
    const read = listPublicApiProcedures(publicApiContract).find(
      ({ route }) => route.operationId === 'brains_documents_versions_get',
    );
    expect(
      read?.input?.safeParse({
        brainId: 'local',
        documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
        version: NON_HEX,
      }).success,
    ).toBe(true);
    expect(
      DocumentVersionSchema.safeParse({
        brainId: 'brain',
        documentId: 'document',
        version: NON_HEX,
        previousVersion: null,
        startedAt: '2026-08-04T00:00:00Z',
        endedAt: '2026-08-04T00:00:00Z',
        rename: null,
        contributors: [{ createdBy: null, actor: null }],
        summaries: [],
        content: '',
      }).success,
    ).toBe(true);
    expect(
      DocumentVersionEntrySchema.safeParse({
        brainId: 'brain',
        documentId: 'document',
        version: NON_HEX,
        previousVersion: NON_HEX,
        startedAt: '2026-08-04T00:00:00Z',
        endedAt: '2026-08-04T00:00:00Z',
        rename: null,
        contributors: [{ createdBy: null, actor: null }],
        summaries: [],
      }).success,
    ).toBe(true);
  });
});

const OK_ROOT = join(import.meta.dirname, '..', '..', '..');

const STRICT_SHA_ENFORCEMENT = /\[0-9a-f\]\{40|\.length\(40\)/;

const SEAM_SERVED_SOURCES: Array<{ label: string; read: () => string }> = [
  {
    label: 'RollbackRequestSchema (core pages.ts)',
    read: () => readFileSync(join(OK_ROOT, SEAM_SERVED_PATHS.rollbackRequest), 'utf8'),
  },
  {
    label: 'public version schemas (core public-api/schemas.ts)',
    read: () => readFileSync(join(OK_ROOT, SEAM_SERVED_PATHS.publicVersionSchemas), 'utf8'),
  },
  {
    label: 'public version read (core public-api/families/shared.ts)',
    read: () => readFileSync(join(OK_ROOT, SEAM_SERVED_PATHS.publicVersionRead), 'utf8'),
  },
];

describe('no seam-served version-identifier site re-tightens to a git-SHA format', () => {
  for (const { label, read } of SEAM_SERVED_SOURCES) {
    test(`${label} enforces no git-SHA format`, () => {
      expect(STRICT_SHA_ENFORCEMENT.test(read())).toBe(false);
    });
  }

  test('the detector can fail — planted positive, and no false positive on the relaxed shape', () => {
    expect(STRICT_SHA_ENFORCEMENT.test('z.string().regex(/^[0-9a-f]{40}$/i)')).toBe(true);
    expect(STRICT_SHA_ENFORCEMENT.test('z.string().length(40)')).toBe(true);
    expect(STRICT_SHA_ENFORCEMENT.test('VersionIdSchema')).toBe(false);
    expect(STRICT_SHA_ENFORCEMENT.test('/^[A-Za-z0-9._~-]+$/')).toBe(false);
  });
});
