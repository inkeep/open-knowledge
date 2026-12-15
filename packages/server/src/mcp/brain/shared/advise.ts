import { validateMermaidFences } from '#optional-services';
import type { AdviseDocument } from '../../../bash/exec-report.ts';
import type { DocumentKindFacts } from '../../../cc1-broadcast.ts';
import type { DocRegistry } from '../../../storage/providers.ts';
import { createWriteAdvisor } from '../../../write-advisor.ts';
import type { WriteAdvisoryTargets } from '../../../write-advisory-links.ts';

export function brainDocumentAdvisor(
  docExtensions: DocumentKindFacts,
  registry: Pick<DocRegistry, 'admittedNames'>,
  writeAdvisoryTargets: () => WriteAdvisoryTargets,
): AdviseDocument {
  const writeAdvisor = createWriteAdvisor({ docExtensions });
  return async (docName, source) => {
    const targets = writeAdvisoryTargets();
    const admitted = await registry.admittedNames();
    const [render, advice] = await Promise.all([
      validateMermaidFences(source, docName).catch(() => undefined),
      writeAdvisor({ docName, source, links: { admitted, targets } }),
    ]);
    return {
      brokenLinks: advice.brokenLinks,
      ...(advice.brokenLinkSuppression === undefined
        ? {}
        : { brokenLinkSuppression: advice.brokenLinkSuppression }),
      warnings: render ?? [],
    };
  };
}
