import { z } from 'zod';

export const SLIDE_ASSET_TAG_HEADER = 'openknowledge-slide-assets';
export const SlidePreviewFieldSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/);
export const SlidePreviewDiagnosticSchema = z
  .strictObject({
    code: z.enum([
      'frontmatter',
      'syntax',
      'asset',
      'limit',
      'capacity',
      'runtime',
      'access',
      'toolchain',
      'outdated',
    ]),
    line: z.number().int().positive().optional(),
    column: z.number().int().positive().optional(),
    field: SlidePreviewFieldSchema.optional(),
    clearedBy: z.literal('image').optional(),
  })
  .refine((diagnostic) => diagnostic.field === undefined || diagnostic.code === 'frontmatter')
  .refine(
    (diagnostic) =>
      diagnostic.clearedBy === undefined ||
      diagnostic.code === 'asset' ||
      diagnostic.code === 'limit',
  );
