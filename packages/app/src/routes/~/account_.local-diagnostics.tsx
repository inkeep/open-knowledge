import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { DEVICE_DIAGNOSTICS_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/local-diagnostics')({
  component: () => <AccountSettingsPage section={DEVICE_DIAGNOSTICS_SECTION} />,
});
