import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { buildRenderedDiff } from '@/lib/rendered-diff/build-rendered-diff';
import { diffSchema } from '@/lib/rendered-diff/diff-extensions';

export function computeRenderedDiff(before: string, after: string) {
  return buildRenderedDiff(before, after, diffSchema, getSharedMarkdownManager());
}
