import { describe, expect, it } from 'vitest';
import {
  BrainReadVersionSchema,
  DocumentTextEventSchema,
  DocumentTextResultSchema,
  FindDocumentsPossiblyContainingTextInputSchema,
  GetDocumentMetadataInputSchema,
  ListBrainEntriesInputSchema,
  ReadDocumentTextsInputSchema,
} from './contract.ts';

describe('project read admission', () => {
  it('defaults listing scope and persisted document reads', () => {
    expect(ListBrainEntriesInputSchema.parse({})).toEqual({ recursive: true, limit: 100 });
    expect(ReadDocumentTextsInputSchema.parse({ documents: [{ documentId: 'doc' }] })).toEqual({
      documents: [{ documentId: 'doc', source: 'persisted' }],
    });
  });

  it('allows persisted versions and rejects version-pinned mirrors', () => {
    const version = { epoch: 'epoch', seq: 0 };
    expect(
      ReadDocumentTextsInputSchema.safeParse({ documents: [{ documentId: 'doc', version }] })
        .success,
    ).toBe(true);
    expect(
      ReadDocumentTextsInputSchema.safeParse({
        documents: [{ documentId: 'doc', source: 'mirror', version }],
      }).success,
    ).toBe(false);
  });

  it('accepts explicit mirror fallback without permitting historical fallback', () => {
    const request = { documentId: 'doc', source: 'mirror-or-persisted' };
    expect(ReadDocumentTextsInputSchema.parse({ documents: [request] })).toEqual({
      documents: [request],
    });
    expect(
      ReadDocumentTextsInputSchema.safeParse({
        documents: [{ ...request, version: { epoch: 'epoch', seq: 1 } }],
      }).success,
    ).toBe(false);
  });

  it('admits bounded document selection and explicit oversize results', () => {
    for (const source of ['persisted', 'mirror', 'mirror-or-persisted']) {
      expect(
        ReadDocumentTextsInputSchema.parse({
          documents: [{ documentId: 'doc', source, maxBytes: 32768 }],
        }),
      ).toEqual({ documents: [{ documentId: 'doc', source, maxBytes: 32768 }] });
      for (const maxBytes of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(
          ReadDocumentTextsInputSchema.safeParse({
            documents: [{ documentId: 'doc', source, maxBytes }],
          }).success,
        ).toBe(false);
      }
    }
    expect(
      ReadDocumentTextsInputSchema.safeParse({
        documents: [{ documentId: 'doc', version: { epoch: 'epoch', seq: 1 }, maxBytes: 32 }],
      }).success,
    ).toBe(true);
    expect(
      DocumentTextResultSchema.parse({ status: 'too-large', documentId: 'doc', totalBytes: 32769 }),
    ).toEqual({ status: 'too-large', documentId: 'doc', totalBytes: 32769 });
  });

  it('bounds batches, paging, identifiers and version sequence numbers', () => {
    expect(ReadDocumentTextsInputSchema.safeParse({ documents: [] }).success).toBe(false);
    expect(
      ReadDocumentTextsInputSchema.safeParse({
        documents: Array.from({ length: 64 }, () => ({ documentId: 'doc' })),
      }).success,
    ).toBe(true);
    expect(
      ReadDocumentTextsInputSchema.safeParse({
        documents: Array.from({ length: 65 }, () => ({ documentId: 'doc' })),
      }).success,
    ).toBe(false);
    expect(
      GetDocumentMetadataInputSchema.safeParse({ documentIds: Array(201).fill('doc') }).success,
    ).toBe(false);
    expect(ListBrainEntriesInputSchema.safeParse({ limit: 201 }).success).toBe(false);
    expect(ListBrainEntriesInputSchema.safeParse({ folderId: 'x'.repeat(257) }).success).toBe(
      false,
    );
    for (const seq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(BrainReadVersionSchema.safeParse({ epoch: 'epoch', seq }).success).toBe(false);
    }
  });

  it('bounds candidate text by UTF-8 bytes while preserving Unicode', () => {
    expect(
      FindDocumentsPossiblyContainingTextInputSchema.parse({ texts: ['🙂'.repeat(64)] }).texts,
    ).toEqual(['🙂'.repeat(64)]);
    expect(
      FindDocumentsPossiblyContainingTextInputSchema.safeParse({ texts: ['🙂'.repeat(65)] })
        .success,
    ).toBe(false);
    expect(FindDocumentsPossiblyContainingTextInputSchema.safeParse({ texts: [''] }).success).toBe(
      false,
    );
    expect(
      FindDocumentsPossiblyContainingTextInputSchema.safeParse({ texts: Array(17).fill('x') })
        .success,
    ).toBe(false);
  });
});

describe('document text events', () => {
  it('carries only refusals in a result event, never document text', () => {
    const ok = {
      status: 'ok',
      documentId: 'doc',
      source: 'persisted',
      version: { epoch: 'e', seq: 1 },
      text: 'hello',
      totalBytes: 5,
      sha256: 'a'.repeat(64),
    };
    expect(DocumentTextResultSchema.safeParse(ok).success).toBe(true);
    expect(DocumentTextEventSchema.safeParse({ kind: 'result', document: ok }).success).toBe(false);
    expect(
      DocumentTextEventSchema.safeParse({
        kind: 'result',
        document: { status: 'not-found', documentId: 'doc' },
      }).success,
    ).toBe(true);
  });
});
