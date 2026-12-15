import { z } from 'zod';
import { DocumentPathSchema } from './document-path.ts';
import {
  SLIDE_ASSET_LIMITS,
  SLIDE_IMAGE_EXTENSIONS,
  SLIDE_IMAGE_MEDIA_TYPES,
} from './slide-assets.ts';
import { SlidePreviewDiagnosticSchema } from './slide-preview-diagnostic.ts';

export {
  SLIDE_ASSET_LIMITS,
  SLIDE_IMAGE_EXTENSIONS,
  SLIDE_IMAGE_MEDIA_TYPES,
  type SlideImageReference,
  SlideImageReferenceError,
  slideImageReferences,
} from './slide-assets.ts';
export {
  SLIDE_ASSET_TAG_HEADER,
  SlidePreviewDiagnosticSchema,
  SlidePreviewFieldSchema,
} from './slide-preview-diagnostic.ts';

const identity = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
export const SlidePreviewRevisionSchema = z.strictObject({
  epoch: identity,
  seq: z.number().int().min(-1),
});
export const SlidePreviewAssetSchema = z.strictObject({
  path: z
    .string()
    .regex(new RegExp(`^/assets/[a-zA-Z0-9_-]+\\.(${SLIDE_IMAGE_EXTENSIONS.join('|')})$`)),
  mediaType: z.enum(SLIDE_IMAGE_MEDIA_TYPES),
  references: z.array(z.string().min(1).max(1024)).max(SLIDE_ASSET_LIMITS.count).default([]),
  base64: z
    .string()
    .max(14_000_000)
    .regex(/^[a-zA-Z0-9+/]*={0,2}$/),
});
export const SlidePreviewSourceSchema = z.strictObject({
  projectId: identity,
  docId: identity,
  epoch: identity,
  seq: z.number().int().min(-1),
  name: DocumentPathSchema.max(1024),
  content: z.string().max(1_000_000),
  assets: z.array(SlidePreviewAssetSchema).max(SLIDE_ASSET_LIMITS.count),
});
export const SlideSourceSnapshotSchema = z.object({
  source: z.object({
    ...SlidePreviewSourceSchema.shape,
    assets: z.array(z.object(SlidePreviewAssetSchema.shape)).max(SLIDE_ASSET_LIMITS.count),
  }),
  subject: z.string().min(1).max(128),
  assetTag: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  assetsReused: z.literal(true).optional(),
});
export const SlidePreviewCommandSchema = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('open'),
    documentId: identity,
    viewerId: z.string().regex(/^[a-f0-9]{48}$/),
  }),
  z.strictObject({ operation: z.literal('renew'), leaseId: z.string().regex(/^[a-f0-9]{48}$/) }),
  z.strictObject({ operation: z.literal('state'), leaseId: z.string().regex(/^[a-f0-9]{48}$/) }),
  z.strictObject({ operation: z.literal('release'), leaseId: z.string().regex(/^[a-f0-9]{48}$/) }),
]);
export type SlidePreviewCommand = z.infer<typeof SlidePreviewCommandSchema>;
export const SlidePreviewSessionSchema = z.strictObject({
  leaseId: z.string().regex(/^[a-f0-9]{48}$/),
  docId: identity,
  previewUrl: z.url({ protocol: /^https?$/ }),
  expiresAt: z.number().int().positive(),
  heartbeatMs: z.number().int().min(1000).max(10_000),
});
export const SlidePreviewStateSchema = z.strictObject({
  // oxlint-disable-next-line ok/no-raw-uuid-validator -- a slide preview runtime ID is a per-process token the preview host mints, never a stored resource
  runtimeId: z.uuid().optional(),
  status: z.enum(['starting', 'ready', 'rejected', 'failed']),
  requested: SlidePreviewRevisionSchema,
  rendered: z.literal('unknown'),
  stale: z.boolean().optional(),
  retryable: z.boolean().optional(),
  diagnostic: SlidePreviewDiagnosticSchema.optional(),
});
export type SlidePreviewDiagnostic = z.infer<typeof SlidePreviewDiagnosticSchema>;
export class SlidePreviewError extends Error {
  readonly diagnostic: SlidePreviewDiagnostic;
  readonly retryable: boolean;
  constructor(diagnostic: SlidePreviewDiagnostic, retryable: boolean) {
    super(
      diagnostic.code === 'capacity' ? 'Slide preview capacity exhausted' : 'Slide preview refused',
    );
    this.diagnostic = diagnostic;
    this.retryable = retryable;
  }
}
export function slidePreviewFailure(error: unknown): {
  diagnostic: SlidePreviewDiagnostic;
  retryable: boolean;
} {
  const diagnostic: SlidePreviewDiagnostic =
    error instanceof SlidePreviewError ? error.diagnostic : { code: 'runtime' };
  return {
    diagnostic,
    retryable:
      (diagnostic.code === 'runtime' || diagnostic.code === 'capacity') &&
      (!(error instanceof SlidePreviewError) || error.retryable),
  };
}
export type SlidePreviewSource = z.infer<typeof SlidePreviewSourceSchema>;
export type SlidePreviewSession = z.infer<typeof SlidePreviewSessionSchema>;
export type SlidePreviewState = z.infer<typeof SlidePreviewStateSchema>;
export function slidePreviewStateError(state: SlidePreviewState): SlidePreviewError {
  const diagnostic = state.diagnostic ?? { code: 'runtime' };
  return new SlidePreviewError(
    diagnostic,
    state.status === 'starting' ||
      (state.status === 'failed' &&
        (diagnostic.code === 'runtime' || diagnostic.code === 'capacity') &&
        state.retryable !== false),
  );
}
export type LocalSlidePreviewResult =
  | { ok: true; kind: 'session'; session: SlidePreviewSession }
  | { ok: true; kind: 'state'; state: SlidePreviewState }
  | { ok: true; kind: 'released' }
  | { ok: false; diagnostic: SlidePreviewDiagnostic; retryable: boolean };
const copyText = z.string().min(1).max(500);
export const SlidePreviewCopySchema = z.strictObject({
  title: copyText,
  unavailable: copyText,
  frontmatter: copyText,
  syntax: copyText,
  asset: copyText,
  limit: copyText,
  capacity: copyText,
  runtime: copyText,
  access: copyText,
  toolchain: copyText.optional(),
  outdated: copyText.optional(),
  outdatedRestart: copyText.optional(),
  retry: copyText,
  offline: copyText,
  location: copyText,
  locale: z.string().min(1).max(64),
  direction: z.enum(['ltr', 'rtl']),
  colorScheme: z.enum(['light', 'dark']),
});
export type SlidePreviewCopy = z.infer<typeof SlidePreviewCopySchema>;
