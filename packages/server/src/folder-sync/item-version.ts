import * as z from 'zod';
import { canonicalJson } from './digest.ts';

const VERSION_PREFIX = 'ofs1.';

const IdSchema = z.string().min(1).max(128);
const CounterSchema = z.int().min(0);

const FolderSyncVersionFieldsSchema = z.discriminatedUnion('resource', [
  z.strictObject({
    resource: z.literal('document'),
    projectId: IdSchema,
    itemId: IdSchema,
    epoch: IdSchema,
    seq: CounterSchema,
    pathRevision: CounterSchema,
    deleted: z.boolean(),
  }),
  z.strictObject({
    resource: z.literal('asset'),
    projectId: IdSchema,
    itemId: IdSchema,
    contentRevision: CounterSchema,
    pathRevision: CounterSchema,
    deleted: z.boolean(),
  }),
  z.strictObject({
    resource: z.literal('path'),
    projectId: IdSchema,
    parentId: IdSchema.nullable(),
    occupant: z
      .strictObject({ kind: z.enum(['document', 'asset', 'folder', 'symlink']), itemId: IdSchema })
      .nullable(),
  }),
  z.strictObject({
    resource: z.literal('references'),
    projectId: IdSchema,
    targetId: IdSchema,
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  }),
]);

export type FolderSyncVersionFields = z.output<typeof FolderSyncVersionFieldsSchema>;

export function encodeFolderSyncVersion(fields: FolderSyncVersionFields): string {
  const parsed = FolderSyncVersionFieldsSchema.parse(fields);
  return `${VERSION_PREFIX}${Buffer.from(canonicalJson(parsed), 'utf8').toString('base64url')}`;
}

export function decodeFolderSyncVersion(
  token: string,
  brainId: string,
): FolderSyncVersionFields | undefined {
  if (!token.startsWith(VERSION_PREFIX)) return undefined;
  const body = token.slice(VERSION_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  const parsed = FolderSyncVersionFieldsSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.projectId !== brainId) return undefined;
  return encodeFolderSyncVersion(parsed.data) === token ? parsed.data : undefined;
}
