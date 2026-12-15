import {
  asTargetNamespace,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  parseGlobalSkillBundleDoc,
  toWikiLinkSlug,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core';

export function buildBrainWikiLinkLookup(docNames: Iterable<string>): WikiLinkLookupIndex {
  const pages = asTargetNamespace('document', docNames);
  const brainPages = new Set([...pages].filter((page) => !parseGlobalSkillBundleDoc(page)));
  return {
    pages,
    pagesBySlug: buildPagesBySlugIndex(brainPages, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(brainPages, toWikiLinkSlug),
  };
}
