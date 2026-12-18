import { useId } from 'react';
import type { TabProps } from './default-components.tsx';

function shownTabLabel(label: string | undefined): string {
  return label?.trim() || 'Tab';
}

export function Tab({ label, id, children }: TabProps) {
  const internalId = useId();
  const panelId = id || `tab-panel-${internalId.replace(/:/g, '')}`;
  const tabButtonId = `${panelId}-tab`;
  const safeLabel = shownTabLabel(label);
  return (
    <section
      className="tab-panel"
      id={panelId}
      role="tabpanel"
      aria-labelledby={tabButtonId}
      data-tab-label={safeLabel}
      data-tab-id={panelId}
    >
      {children}
    </section>
  );
}
