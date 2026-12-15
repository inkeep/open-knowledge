import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { DEVICE_SPELLING_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/spelling')({
  component: () => <AccountSettingsPage section={DEVICE_SPELLING_SECTION} />,
});
