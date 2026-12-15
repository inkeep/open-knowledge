import { useLingui } from '@lingui/react/macro';
import type { Node as PmNode } from '@tiptap/pm/model';
import { classifySeverity, componentNameFromReason, SEVERITY_STYLES } from '../utils/severity';

export function useRawMdxFallbackChrome(node: PmNode) {
  const { t } = useLingui();
  const reason = (node.attrs.reason as string) || t`Parse failed`;
  const severity = classifySeverity(reason);
  const style = SEVERITY_STYLES[severity];
  const unregisteredComponentName = severity === 'info' ? componentNameFromReason(reason) : null;
  const unknownComponentLabel = unregisteredComponentName
    ? t`Unknown component: ${unregisteredComponentName}`
    : null;
  const badge = (
    <span
      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${style.badgeClass}`}
      title={reason}
    >
      {t(style.label)}
    </span>
  );
  return { reason, severity, style, unknownComponentLabel, badge };
}
