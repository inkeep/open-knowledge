import { createFileRoute, notFound } from '@tanstack/react-router';
import { ThisMacHomeRoute } from '@/cloud-web/desktop-window/ThisMacHomeRoute';
import { PageNotFound } from '@/cloud-web/PageNotFound';

export const Route = createFileRoute('/this-device/')({
  beforeLoad: ({ context }) => {
    if (context.clients.thisComputer === null) throw notFound();
  },
  notFoundComponent: PageNotFound,
  component: ThisComputerHome,
});

function ThisComputerHome() {
  return <ThisMacHomeRoute />;
}
