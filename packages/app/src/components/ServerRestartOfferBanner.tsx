import { InstallerHeaderBanner } from '@/components/InstallerHeaderBanner';
import { serverRestartOffer } from '@/lib/install-server-drift-listener';

export function ServerRestartOfferBanner() {
  return <InstallerHeaderBanner store={serverRestartOffer} testId="server-restart-offer-banner" />;
}
