import type { PrecomputedParse } from './bridge-intake.ts';

export interface MarkdownParseEmbedResolver {
  resolveEmbed: (basename: string, sourcePath: string) => string | null;
  resolveSize?: (basename: string, sourcePath: string) => number | null;
  sourcePath: string;
}

export type PrepareMarkdownParse = (
  rawContent: string,
  embedResolver?: MarkdownParseEmbedResolver,
) => Promise<PrecomputedParse | undefined>;
