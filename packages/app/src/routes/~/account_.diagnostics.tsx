import { createFileRoute } from '@tanstack/react-router';
import { AccountDiagnosticsPage } from '@/cloud-web/AccountPage';

export const Route = createFileRoute('/~/account_/diagnostics')({
  component: AccountDiagnosticsPage,
});
