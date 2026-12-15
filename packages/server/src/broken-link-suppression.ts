import {
  BROKEN_LINK_SUPPRESSION_REASONS,
  type BrokenLinkSuppression,
  type BrokenLinkSuppressionReason,
} from '@inkeep/openknowledge-core';

const SUPPRESSION_EXPLANATIONS = {
  'reserved-log-policy':
    'a reserved `log.md` records history whose links are expected not to resolve. Nothing here is yours to repair — repairing them rewrites the history the log exists to keep. If the user asks to see these findings, the dead-link list from `links` includes them.',
} as const satisfies Record<BrokenLinkSuppressionReason, string>;

function isKnownSuppressionReason(reason: string): reason is BrokenLinkSuppressionReason {
  return (BROKEN_LINK_SUPPRESSION_REASONS as readonly string[]).includes(reason);
}

function suppressionExplanation(reason: string): string {
  if (isKnownSuppressionReason(reason)) return SUPPRESSION_EXPLANATIONS[reason];
  return `this build does not recognize the brain policy "${reason}", so it cannot say why. Treat the withheld findings as not yours to repair and ask the user if they need to see them.`;
}

function suppressionCountPhrase(suppression: BrokenLinkSuppression): string {
  return `${suppression.count} broken-link finding${suppression.count === 1 ? '' : 's'}`;
}

export function createReservedLogBrokenLinkSuppression(
  count: number,
): BrokenLinkSuppression | undefined {
  return count > 0 ? { reason: 'reserved-log-policy', count } : undefined;
}

export function formatBrokenLinkSuppressionLine(suppression: BrokenLinkSuppression): string {
  return `ℹ ${suppressionCountPhrase(suppression)} withheld by brain policy, so \`brokenLinks: []\` above does NOT mean every link resolves — ${suppressionExplanation(suppression.reason)}`;
}

export function formatBrokenLinkSuppressionBrief(suppression: BrokenLinkSuppression): string {
  return `ℹ ${suppressionCountPhrase(suppression)} withheld by brain policy (see brokenLinkSuppression); this filtered result does NOT mean every link resolves, and there is nothing to repair.`;
}
