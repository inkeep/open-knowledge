import { Buffer } from 'node:buffer';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type { InternalImportPathReason } from '@inkeep/openknowledge-core/public-api/import-records';
import { z } from 'zod';
import { migrations } from '../db/migrations.generated.ts';

export const BRAIN_IMPORT_FORMAT_VERSION = 1;

export const BRAIN_IMPORT_TABLES = [
  'principals',
  'folders',
  'directory_revisions',
  'docs',
  'symlinks',
  'catalog_events',
  'doc_updates',
  'doc_update_chunks',
  'comment_threads',
  'comment_messages',
  'skill_imports',
  'skill_baselines',
  'skill_baseline_chunks',
] as const;
export type BrainImportTable = (typeof BRAIN_IMPORT_TABLES)[number];

const BinaryValueSchema = z.strictObject({ b64: z.string() });
const ImportValueSchema = z.union([z.string(), z.number(), z.null(), BinaryValueSchema]);
export type BrainImportValue = z.infer<typeof ImportValueSchema>;

export const BrainImportRowSchema = z.record(
  z.string().regex(/^[a-z_][a-z0-9_]*$/),
  ImportValueSchema,
);
export type BrainImportRow = z.infer<typeof BrainImportRowSchema>;

export const BrainImportBatchSchema = z.strictObject({
  formatVersion: z.literal(BRAIN_IMPORT_FORMAT_VERSION),
  table: z.enum(BRAIN_IMPORT_TABLES),
  rows: z.array(BrainImportRowSchema).min(1),
});
export type BrainImportBatch = z.infer<typeof BrainImportBatchSchema>;

export const BrainImportCountsSchema = z.partialRecord(
  z.enum(BRAIN_IMPORT_TABLES),
  z.number().int().nonnegative(),
);
export type BrainImportCounts = z.infer<typeof BrainImportCountsSchema>;

export const BrainImportManifestSchema = z.strictObject({
  formatVersion: z.literal(BRAIN_IMPORT_FORMAT_VERSION),
  migrationTag: z.string().min(1),
  migrationCount: z.number().int().nonnegative(),
  ownerLocalIds: z.array(z.string().min(1)).max(64),
  counts: BrainImportCountsSchema,
  batches: z.number().int().nonnegative(),
});
export type BrainImportManifest = z.infer<typeof BrainImportManifestSchema>;

export function currentMigrationTag(): { readonly tag: string; readonly count: number } {
  const last = migrations.at(-1);
  if (!last) throw new Error('Migration bundle is empty');
  return { tag: last.hash, count: migrations.length };
}

export function encodeImportValue(value: unknown): BrainImportValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Uint8Array) return { b64: Buffer.from(value).toString('base64') };
  if (value instanceof ArrayBuffer) return { b64: Buffer.from(value).toString('base64') };
  throw new Error(`Unsupported import value of type ${typeof value}`);
}

export function decodeImportValue(value: BrainImportValue): string | number | null | Buffer {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  return Buffer.from(value.b64, 'base64');
}

export function importValueBytes(value: BrainImportValue): number {
  if (value === null) return 4;
  if (typeof value === 'number') return 16;
  if (typeof value === 'string') return value.length + 2;
  return value.b64.length + 10;
}

export type BrainImportRefusalDetails = Readonly<Record<string, string | number>> & {
  readonly reason?: InternalImportPathReason;
};

export const IMPORT_RECORD_BREAKS_A_RULE =
  "An import record breaks a rule of the brain's data, such as bytes that do not fit its byteLength";

export class BrainImportRefusedError extends Error {
  readonly code: ErrorName;
  readonly details: BrainImportRefusalDetails;
  readonly column: string | undefined;
  constructor(
    code: ErrorName,
    message: string,
    details: BrainImportRefusalDetails = {},
    options: { readonly column?: string } = {},
  ) {
    super(message);
    this.name = 'ProjectImportRefusedError';
    this.code = code;
    this.details = details;
    this.column = options.column;
  }

  locatedAt(recordIndex: number, field: string | undefined): BrainImportRefusedError {
    return new BrainImportRefusedError(this.code, this.message, {
      ...this.details,
      recordIndex,
      ...(field === undefined ? {} : { field }),
    });
  }
}
