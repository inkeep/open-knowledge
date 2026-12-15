import { useLingui } from '@lingui/react/macro';
import { HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import { type InstallerBannerStore, useInstallerBanner } from '@/lib/installer-banner-store';

export function InstallerHeaderBanner({
  store,
  testId,
}: {
  store: InstallerBannerStore;
  testId: string;
}) {
  const { i18n } = useLingui();
  const banner = useInstallerBanner(store);
  if (banner === null) return null;
  return (
    <HeaderBanner
      severity="warning"
      testId={testId}
      detail={
        banner.detail !== undefined && 'id' in banner.detail ? i18n._(banner.detail) : banner.detail
      }
      onDismiss={banner.onDismiss}
      dismissDisabled={banner.busy}
      actions={
        <NoticeActionControl
          variant="outline"
          action={{
            kind: banner.action.kind,
            label: i18n._(banner.action.label),
            busy: banner.busy,
            onSelect: banner.onAction,
          }}
        />
      }
    >
      {i18n._(banner.body)}
    </HeaderBanner>
  );
}
