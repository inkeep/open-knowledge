import { useLingui } from '@lingui/react/macro';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from './cloud-connection-copy';
import { usePresentedPendingBrain } from './pending-brain-presentation';

export function useSettingsLoadingReason(): string {
  const { t } = useLingui();
  const pendingBrain = usePresentedPendingBrain();
  if (pendingBrain !== null) return t(BRAIN_SETUP_UNAVAILABLE_MESSAGE);
  return t`Settings are still loading. Try again in a moment.`;
}
