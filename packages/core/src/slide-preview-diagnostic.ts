import { z } from 'zod';

export const SLIDE_ASSET_TAG_HEADER = 'openknowledge-slide-assets';
export const SlideSourceETagSchema = z
  .string()
  .min(1)
  .meta({ description: 'ETag of the deck and its images for this reader.' });
export const SlidePreviewFieldSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/);
export const SlidePreviewDiagnosticSchema = z
  .strictObject({
    code: z
      .enum([
        'frontmatter',
        'syntax',
        'asset',
        'limit',
        'capacity',
        'runtime',
        'access',
        'toolchain',
        'outdated',
      ])
      .meta({ description: 'Kind of problem preventing the slide preview.' }),
    line: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({ description: 'Line in the deck source, starting at one.' }),
    column: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({ description: 'Position on that line, starting at one.' }),
    field: SlidePreviewFieldSchema.optional().meta({
      description: 'Frontmatter key that needs correction.',
    }),
    clearedBy: z
      .literal('image')
      .optional()
      .meta({ description: 'Changing an image may resolve the problem without editing the deck.' }),
  })
  .refine((diagnostic) => diagnostic.field === undefined || diagnostic.code === 'frontmatter')
  .refine(
    (diagnostic) =>
      diagnostic.clearedBy === undefined ||
      diagnostic.code === 'asset' ||
      diagnostic.code === 'limit',
  );
