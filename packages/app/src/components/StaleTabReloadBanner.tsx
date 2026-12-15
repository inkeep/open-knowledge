import { InstallerHeaderBanner } from '@/components/InstallerHeaderBanner';
import { staleTabReloadPrompt } from '@/lib/install-stale-tab-reload-prompt';

export function StaleTabReloadBanner() {
  return <InstallerHeaderBanner store={staleTabReloadPrompt} testId="stale-tab-reload-banner" />;
}
