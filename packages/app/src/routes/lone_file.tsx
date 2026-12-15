import { createFileRoute, notFound } from '@tanstack/react-router';
import { App } from '@/App';
import { PageNotFound } from '@/cloud-web/PageNotFound';

export const Route = createFileRoute('/lone_file')({
  beforeLoad: ({ context }) => {
    if (context.windowKind !== 'lone-file') throw notFound();
  },
  notFoundComponent: PageNotFound,
  component: App,
});
