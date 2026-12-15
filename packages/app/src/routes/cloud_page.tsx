import { createFileRoute } from '@tanstack/react-router';
import { CloudBrainArrivalPage } from '@/cloud-web/desktop-window/CloudBrainArrivalPage';
import { enterCloudPage, readCloudPageSearch } from '@/cloud-web/desktop-window/cloud-page';
import { PageNotFound } from '@/cloud-web/PageNotFound';
import { ShellPageLoading } from '@/cloud-web/ShellPageState';
import { CLOUD_PAGE_PATH } from '@/cloud-web/this-computer-paths';

export const Route = createFileRoute('/cloud_page')({
  validateSearch: readCloudPageSearch,
  beforeLoad: async ({ search, abortController }) => ({
    arrival: await enterCloudPage(search, abortController.signal),
  }),
  pendingMs: 0,
  pendingComponent: ShellPageLoading,
  notFoundComponent: PageNotFound,
  component: CloudPageRoute,
});

function CloudPageRoute() {
  const { arrival } = Route.useRouteContext();
  return <CloudBrainArrivalPage arrival={arrival} arrivalPath={CLOUD_PAGE_PATH} namesPage />;
}
