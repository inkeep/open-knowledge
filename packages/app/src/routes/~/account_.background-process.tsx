import { createFileRoute } from '@tanstack/react-router';
import { AccountSettingsPage } from '@/cloud-web/AccountPage';
import { DEVICE_BACKGROUND_PROCESS_SECTION } from '@/cloud-web/settings-sections';

export const Route = createFileRoute('/~/account_/background-process')({
  component: () => <AccountSettingsPage section={DEVICE_BACKGROUND_PROCESS_SECTION} />,
});
