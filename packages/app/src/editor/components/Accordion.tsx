/**
 * Body renders inside `.accordion-body` unconditionally — browsers display:none the content when
 * `[open]` is unset, but PM's DOM is retained so children stay live per Precedent #no-hidden-content (all user
 * content visible / editable).
 */

import { useLingui } from '@lingui/react/macro';
import { ChevronRight } from 'lucide-react';
import { InlinePropText } from './InlineTextEdit.tsx';
import { resolveLucideIcon } from './lucide-icon-allowlist.ts';

interface AccordionProps {
  title?: string;
  defaultOpen?: boolean;
  icon?: string;
  description?: string;
  id?: string;
  name?: string;
  children?: React.ReactNode;
}

export function Accordion(props: AccordionProps) {
  const { t } = useLingui();
  const IconOverride = resolveLucideIcon(props.icon);

  return (
    <details
      className="accordion"
      data-accordion-icon={IconOverride ? 'custom' : undefined}
      open={props.defaultOpen}
      id={props.id}
      name={props.name}
    >
      <summary className="accordion-summary" contentEditable={false}>
        <ChevronRight size={14} className="accordion-chevron" aria-hidden="true" />
        {IconOverride ? (
          <IconOverride size={16} className="accordion-icon" aria-hidden="true" />
        ) : null}
        <span className="accordion-title-group">
          <InlinePropText
            propName="title"
            value={props.title}
            fallback="Accordion"
            className="accordion-title"
            ariaLabel={t`Title`}
            insideSummary
            restoreWhenEmpty
          />
          {props.description ? (
            <InlinePropText
              propName="description"
              value={props.description}
              className="accordion-description"
              ariaLabel={t`Description`}
              insideSummary
            />
          ) : null}
        </span>
      </summary>
      <div className="accordion-body">{props.children}</div>
    </details>
  );
}
