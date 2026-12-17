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
  readonly documentPath: string;
  readonly source: string;
  readonly links?: WriteAdvisoryLinkInventory;
}

export type WriteAdvisor = (input: WriteAdviceInput) => Promise<WriteLinkAdvisoryProjection>;

export function createWriteAdvisor(): WriteAdvisor {
  return async ({ documentPath, source, links }) => {
    if (links === undefined) return { brokenLinks: [] };
    return projectWriteAdvisoryLinks(
      computeWriteAdvisoryLinks(source, documentPath, links.admitted, links.targets),
      documentPath,
    );
  };
}
