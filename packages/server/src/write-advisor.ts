import type { DocumentKindFacts } from './cc1-broadcast.ts';
import {
  projectWriteAdvisoryLinks,
  type WriteLinkAdvisoryProjection,
} from './link-advisory-policy.ts';
import { computeWriteAdvisoryLinks, type WriteAdvisoryTargets } from './write-advisory-links.ts';

interface WriteAdvisoryLinkInventory {
  readonly admitted: readonly string[];
  readonly targets: WriteAdvisoryTargets;
}

interface WriteAdviceInput {
  readonly docName: string;
  readonly source: string;
  readonly links?: WriteAdvisoryLinkInventory;
}

export type WriteAdvisor = (input: WriteAdviceInput) => Promise<WriteLinkAdvisoryProjection>;

export function createWriteAdvisor(sources: {
  readonly docExtensions: DocumentKindFacts;
}): WriteAdvisor {
  return async ({ docName, source, links }) => {
    if (links === undefined) return { brokenLinks: [] };
    return projectWriteAdvisoryLinks(
      computeWriteAdvisoryLinks(
        sources.docExtensions,
        source,
        docName,
        links.admitted,
        links.targets,
      ),
      docName,
    );
  };
}
