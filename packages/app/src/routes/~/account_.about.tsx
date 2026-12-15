import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { DEVICE_ABOUT_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/about')({
  component: () => <AccountSettingsPage section={DEVICE_ABOUT_SECTION} />,
});
