import {
  type AdvisoryWarning,
  type BrokenLinkSuppression,
  isReservedLogDoc,
  type LinkCheckDeferredWarning,
} from '@inkeep/openknowledge-core';
import { createReservedLogBrokenLinkSuppression } from './broken-link-suppression.ts';
import type { WriteAdvisoryLink } from './write-advisory-links.ts';

const LINK_CHECK_DEFERRED_WARNING: LinkCheckDeferredWarning = {
  kind: 'link_check_deferred',
  message:
    'Link checks were skipped because the link index is still building after server start, so an empty `brokenLinks` does not mean every link resolves. Links in this document are checked again when it is written or edited after startup finishes.',
};

export interface WriteLinkAdvisoryProjection {
  brokenLinks: WriteAdvisoryLink[];
  brokenLinkSuppression?: BrokenLinkSuppression;
}

export interface DocumentAdvisories extends WriteLinkAdvisoryProjection {
  warnings: AdvisoryWarning[];
}

export interface WriteLinkAdvisory {
  links: WriteLinkAdvisoryProjection;
  warnings: LinkCheckDeferredWarning[];
}

export function deferredWriteLinkAdvisory(): WriteLinkAdvisory {
  return { links: { brokenLinks: [] }, warnings: [LINK_CHECK_DEFERRED_WARNING] };
}

export function projectWriteAdvisoryLinks(
  detected: WriteAdvisoryLink[],
  sourceDocumentPath: string,
): WriteLinkAdvisoryProjection {
  if (detected.length === 0 || !isReservedLogDoc(sourceDocumentPath)) {
    return { brokenLinks: detected };
  }
  return {
    brokenLinks: [],
    brokenLinkSuppression: createReservedLogBrokenLinkSuppression(detected.length),
  };
}
