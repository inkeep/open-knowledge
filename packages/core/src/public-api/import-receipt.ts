import * as z from 'zod';

const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const ImportReceiptSchema = z
  .object({
    formatVersion: z.literal(1).meta({ description: 'Receipt encoding version. Always `1`.' }),
    digest: digest.meta({
      description:
        'SHA-256 of the entire receipt stream in lowercase hexadecimal. The server compares it with `expectedDigest` when sealing the import.',
    }),
    counts: z
      .object({
        folders: count.meta({ description: 'Active folders.' }),
        docs: count.meta({ description: 'Active documents.' }),
        symlinks: count.meta({ description: 'Active symbolic links.' }),
        updates: count.meta({ description: 'Updates to active documents.' }),
        events: count.meta({ description: 'Catalog events excluding assets.' }),
        threads: count.meta({ description: 'Comment threads.' }),
        messages: count.meta({ description: 'Comment messages.' }),
      })
      .meta({
        id: 'ImportReceiptCounts',
        description: 'Imported record counts by type.',
      }),
    documents: z
      .array(
        z
          .object({
            documentId: z.string().meta({ description: 'ID of the imported document.' }),
            digest: digest.meta({
              description:
                'SHA-256 of the document’s `D`, `U` and `X` lines in lowercase hexadecimal.',
            }),
          })
          .meta({ description: 'Digest of a single document.' }),
      )
      .meta({
        id: 'ImportReceiptDocuments',
        description: 'Per-document digests, ordered by `documentId`.',
      }),
  })
  .meta({
    id: 'FileTransferImportReceipt',
    description: 'Summarizes imported folders, documents, history and comments. Excludes assets.',
  });
