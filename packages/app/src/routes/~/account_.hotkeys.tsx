import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { ACCOUNT_HOTKEYS_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/hotkeys')({
  component: () => <AccountSettingsPage section={ACCOUNT_HOTKEYS_SECTION} />,
});
