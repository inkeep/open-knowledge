import { describe, expect, test } from 'vitest';
import { RenamePathReceiptSchema } from './rename-path-receipt.ts';

const EARLIER_RECEIPT = {
  renamed: [{ fromPath: 'notes/a.md', toPath: 'notes/b.mdx' }],
  renamedAssets: [{ fromPath: 'a.png', toPath: 'b.png' }],
  skippedDocs: [
    { path: 'notes/d.md', reason: 'rewrite-failed' },
    { path: 'notes/e.mdx', reason: 'too-large' },
  ],
  linksNotRewritten: { reason: 'storage-full', detail: 'The brain has run out of storage space.' },
};

const PUBLISHED_RECEIPT = {
  renamed: EARLIER_RECEIPT.renamed,
  renamedAssets: EARLIER_RECEIPT.renamedAssets,
  rewrittenDocs: [],
  skippedDocs: [
    { path: 'notes/d.md', reason: 'rewrite_failed' },
    { path: 'notes/e.mdx', reason: 'too_large' },
  ],
  linksNotRewritten: {
    reason: 'storage_full',
    detail: 'The brain has run out of storage space.',
  },
};

describe('a move receipt from an earlier server', () => {
  test('keeps its mappings and gains the published skip and stop reasons', () => {
    expect(RenamePathReceiptSchema.parse(EARLIER_RECEIPT)).toEqual(PUBLISHED_RECEIPT);
  });

  test('a receipt already in the published spelling parses unchanged', () => {
    expect(RenamePathReceiptSchema.parse(PUBLISHED_RECEIPT)).toEqual(PUBLISHED_RECEIPT);
  });

  test('a skip reason no release published keeps its mappings and repair details', () => {
    const unknown = {
      ...PUBLISHED_RECEIPT,
      skippedDocs: [{ path: 'notes/d.md', reason: 'a-reason-from-a-later-release' }],
    };

    expect(RenamePathReceiptSchema.parse(unknown)).toEqual(unknown);
  });

  test('a stop reason no release published keeps its mappings and repair details', () => {
    const unknown = {
      ...PUBLISHED_RECEIPT,
      linksNotRewritten: {
        reason: 'a-stop-reason-from-a-later-release',
        detail: 'The brain has run out of storage space.',
      },
    };

    expect(RenamePathReceiptSchema.parse(unknown)).toEqual(unknown);
  });

  test('a receipt that leaves out the link report gains empty lists and a null stop', () => {
    expect(
      RenamePathReceiptSchema.parse({
        renamed: EARLIER_RECEIPT.renamed,
        renamedAssets: EARLIER_RECEIPT.renamedAssets,
      }),
    ).toEqual({
      renamed: EARLIER_RECEIPT.renamed,
      renamedAssets: EARLIER_RECEIPT.renamedAssets,
      rewrittenDocs: [],
      skippedDocs: [],
      linksNotRewritten: null,
    });
  });

  test('a skip with no reason is still refused', () => {
    const incomplete = {
      ...PUBLISHED_RECEIPT,
      skippedDocs: [{ path: 'notes/d.md' }],
    };

    expect(RenamePathReceiptSchema.safeParse(incomplete).success).toBe(false);
  });
});
