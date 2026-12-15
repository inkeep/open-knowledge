import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';

export type DocParseSurface = Pick<
  NonNullable<Parameters<MarkdownManager['parseWithFallback']>[1]>,
  'resolveEmbed' | 'resolveSize'
> & { docName?: string };

export function createDocCanonicalizer(
  mdManager: MarkdownManager,
  opts: DocParseSurface,
): (body: string) => string {
  const parseOpts =
    opts.resolveEmbed && opts.docName
      ? {
          resolveEmbed: opts.resolveEmbed,
          resolveSize: opts.resolveSize,
          sourcePath: opts.docName,
        }
      : undefined;
  return (body: string): string =>
    mdManager.serialize(mdManager.parseWithFallback(body, parseOpts));
}
