import { validateMermaidFences } from '#optional-services';
import type { AdviseDocument } from '../../../bash/exec-report.ts';
import { componentPropWarnings } from '../../../component-prop-advice.ts';
import { BUILT_IN_COMPONENTS } from '../../../component-reference.ts';
import type { DocRegistry } from '../../../storage/providers.ts';
import { createWriteAdvisor } from '../../../write-advisor.ts';
import type { WriteAdvisoryTargets } from '../../../write-advisory-links.ts';

export function brainDocumentAdvisor(
  registry: Pick<DocRegistry, 'admittedNames'>,
  writeAdvisoryTargets: () => WriteAdvisoryTargets,
): AdviseDocument {
  const writeAdvisor = createWriteAdvisor();
  return async (documentPath, source) => {
    const targets = writeAdvisoryTargets();
    const admitted = await registry.admittedNames();
    const [render, advice] = await Promise.all([
      validateMermaidFences(source, documentPath).catch(() => undefined),
      writeAdvisor({ documentPath, source, links: { admitted, targets } }),
    ]);
    return {
      brokenLinks: advice.brokenLinks,
      ...(advice.brokenLinkSuppression === undefined
        ? {}
        : { brokenLinkSuppression: advice.brokenLinkSuppression }),
      warnings: [...(render ?? []), ...componentPropWarnings(source, BUILT_IN_COMPONENTS)],
    };
  };
}
