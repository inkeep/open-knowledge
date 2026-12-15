import { createFileRoute } from '@tanstack/react-router';
import { AccountProfilePage } from '@/cloud-web/AccountPage';

export const Route = createFileRoute('/~/account_/profile')({
  component: AccountProfilePage,
});
