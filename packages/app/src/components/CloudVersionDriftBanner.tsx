import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { useProtocolDrift } from '@/lib/server-protocol-store';

export function CloudVersionDriftBanner() {
  const drift = useProtocolDrift();
  const [dismissed, setDismissed] = useState(false);
  const updateRequired = useAppUpdateRequired();
  if (!brainCapabilities().rendererVersionDrift) return null;
  if (drift !== 'drift' || dismissed || updateRequired) return null;

  return (
    <HeaderBanner
      severity="warning"
      testId="cloud-version-drift-banner"
      onDismiss={() => setDismissed(true)}
    >
      <Trans>Update OpenKnowledge Desktop to keep working with this brain</Trans>
    </HeaderBanner>
  );
}
