import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { DEVICE_PLUGINS_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/plugins')({
  component: () => <AccountSettingsPage section={DEVICE_PLUGINS_SECTION} />,
});
