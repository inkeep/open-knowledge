import { createFileRoute } from '@tanstack/react-router';
import { AccountWorkspacesPage } from '@/cloud-web/AccountPage';

export const Route = createFileRoute('/~/account_/workspaces')({
  component: AccountWorkspacesPage,
});
