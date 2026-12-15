import {
  type ContractRouterClient,
  eventIterator,
  type InferContractRouterInputs,
  type InferContractRouterOutputs,
  oc,
} from '@orpc/contract';
import { z } from 'zod';

const identifier = z.string().min(1).max(256);
const path = z.string().min(1).max(4096);
const token = z.string().min(1).max(4096);
const byteCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const MAX_DOCUMENTS_PER_TEXT_READ = 64;
const paging = { cursor: token.optional(), limit: z.number().int().min(1).max(200).default(100) };

export const BrainReadVersionSchema = z.strictObject({ epoch: identifier, seq: byteCount });
export type BrainReadVersion = z.infer<typeof BrainReadVersionSchema>;

export const BrainEntrySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('document'), documentId: identifier, path }),
  z.object({ kind: z.literal('folder'), folderId: identifier, path }),
  z.object({ kind: z.literal('asset'), assetId: identifier, path, sizeBytes: byteCount }),
]);
export type BrainEntry = z.infer<typeof BrainEntrySchema>;

export const ListBrainEntriesInputSchema = z.strictObject({
  folderId: identifier.optional(),
  recursive: z.boolean().default(true),
  ...paging,
});
export const ListBrainEntriesOutputSchema = z.object({
  entries: z.array(BrainEntrySchema).max(200),
  revision: identifier,
  nextCursor: token.nullable(),
});

export const DocumentTextRequestSchema = z.union([
  z.strictObject({
    documentId: identifier,
    source: z.literal('persisted').default('persisted'),
    version: BrainReadVersionSchema.optional(),
    maxBytes: byteCount.min(1).optional(),
  }),
  z.strictObject({
    documentId: identifier,
    source: z.literal('mirror'),
    maxBytes: byteCount.min(1).optional(),
  }),
  z.strictObject({
    documentId: identifier,
    source: z.literal('mirror-or-persisted'),
    maxBytes: byteCount.min(1).optional(),
  }),
]);
const DocumentTextBatchInputSchema = z.strictObject({
  documents: z.array(DocumentTextRequestSchema).min(1).max(MAX_DOCUMENTS_PER_TEXT_READ),
});
export const ReadDocumentTextsInputSchema = DocumentTextBatchInputSchema;

const documentTextRefusals = [
  z.object({ status: z.literal('too-large'), documentId: identifier, totalBytes: byteCount }),
  z.object({ status: z.literal('not-found'), documentId: identifier }),
  z.object({ status: z.literal('mirror-unavailable'), documentId: identifier }),
  z.object({
    status: z.literal('version-unavailable'),
    documentId: identifier,
    requestedVersion: BrainReadVersionSchema,
    currentVersion: BrainReadVersionSchema.nullable(),
  }),
] as const;
export const DocumentTextRefusalSchema = z.discriminatedUnion('status', documentTextRefusals);
export type DocumentTextRefusal = z.infer<typeof DocumentTextRefusalSchema>;
export const DocumentTextResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    documentId: identifier,
    source: z.enum(['persisted', 'mirror']),
    version: BrainReadVersionSchema,
    text: z.string(),
    totalBytes: byteCount,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  ...documentTextRefusals,
]);
export type DocumentTextResult = z.infer<typeof DocumentTextResultSchema>;
export const ReadDocumentTextsOutputSchema = z.object({
  documents: z.array(DocumentTextResultSchema).min(1).max(MAX_DOCUMENTS_PER_TEXT_READ),
});

export const StreamDocumentTextsInputSchema = DocumentTextBatchInputSchema;
export const DocumentTextEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('begin'),
    documentId: identifier,
    source: z.enum(['persisted', 'mirror']),
    version: BrainReadVersionSchema,
    totalBytes: byteCount,
  }),
  z.object({
    kind: z.literal('chunk'),
    documentId: identifier,
    offsetBytes: byteCount,
    text: z.string().min(1),
  }),
  z.object({
    kind: z.literal('end'),
    documentId: identifier,
    totalBytes: byteCount,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  z.object({ kind: z.literal('result'), document: DocumentTextRefusalSchema }),
]);
export type DocumentTextEvent = z.infer<typeof DocumentTextEventSchema>;

export const GetDocumentMetadataInputSchema = z.strictObject({
  documentIds: z.array(identifier).min(1).max(200),
});
export const DocumentMetadataResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    documentId: identifier,
    path,
    persistedVersion: BrainReadVersionSchema.nullable(),
    mirror: z.object({ version: BrainReadVersionSchema, sizeBytes: byteCount }).nullable(),
  }),
  z.object({ status: z.literal('not-found'), documentId: identifier }),
]);
export type DocumentMetadataResult = z.infer<typeof DocumentMetadataResultSchema>;
export const GetDocumentMetadataOutputSchema = z.object({
  documents: z.array(DocumentMetadataResultSchema).min(1).max(200),
});

const candidateText = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => new TextEncoder().encode(value).byteLength <= 256, {
    error: 'Text must fit in 256 UTF-8 bytes.',
  });
export const FindDocumentsPossiblyContainingTextInputSchema = z.strictObject({
  texts: z.array(candidateText).min(1).max(16),
  ...paging,
});
export const FindDocumentsPossiblyContainingTextOutputSchema = z.object({
  documentIds: z.array(identifier).max(200),
  revision: identifier,
  coverage: z.enum(['complete', 'incomplete']),
  nextCursor: token.nullable(),
});

export const BRAIN_READS_CONTRACT_VERSION = 1;

const read = oc.errors({
  BAD_REQUEST: {},
  FORBIDDEN: {},
  PRECONDITION_FAILED: {},
  RESOURCE_EXHAUSTED: {},
  SERVICE_UNAVAILABLE: {},
});
export const brainReadsContract = {
  listProjectEntries: read.input(ListBrainEntriesInputSchema).output(ListBrainEntriesOutputSchema),
  readDocumentTexts: read.input(ReadDocumentTextsInputSchema).output(ReadDocumentTextsOutputSchema),
  streamDocumentTexts: read
    .input(StreamDocumentTextsInputSchema)
    .output(eventIterator(DocumentTextEventSchema)),
  getDocumentMetadata: read
    .input(GetDocumentMetadataInputSchema)
    .output(GetDocumentMetadataOutputSchema),
  findDocumentsPossiblyContainingText: read
    .input(FindDocumentsPossiblyContainingTextInputSchema)
    .output(FindDocumentsPossiblyContainingTextOutputSchema),
};
export type BrainReadInputs = InferContractRouterInputs<typeof brainReadsContract>;
export type BrainReadOutputs = InferContractRouterOutputs<typeof brainReadsContract>;
export type BrainReadClient = ContractRouterClient<typeof brainReadsContract>;
