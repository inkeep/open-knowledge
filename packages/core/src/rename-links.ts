export { applyFastDiff } from './bridge/apply-diff.ts';
export { prependFrontmatter, stripFrontmatter } from './extensions/frontmatter.ts';
export {
  formatAngleDestination,
  formatRawDestination,
} from './markdown/angle-destination-escapes.ts';
export { normalizeDocRelativeAssetUrl } from './markdown/resolve-image-url.ts';
export { normalizeWikiSeparatorEscapes, rawSegmentOr } from './markdown/wiki-escape.ts';
export { JSX_SRC_REF_TAGS, type JsxSrcRefTagSpec } from './registry/jsx-src-ref-tags.ts';
export { isExternalHref, resolveAssetBrainPath } from './utils/link-targets.ts';
export {
  encodeHrefPath,
  encodeHrefPathSegment,
  encodeMediaSrcPathSegment,
  resolveInternalHrefPath,
} from './utils/resolve-internal-href.ts';
