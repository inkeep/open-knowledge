import { createFileRoute } from '@tanstack/react-router';
import { DoorwayError } from '@/cloud-web/DoorwayError';
import { enterWorkspaceSettingsById } from '@/cloud-web/doorway';
import { ShellFrameOutline } from '@/cloud-web/ShellFrame';
import { WorkspaceByIdUnavailable } from '@/cloud-web/WorkspaceByIdUnavailable';
import { billingCheckoutStart } from '@/settings/sections/billing-view';

export const Route = createFileRoute('/~/workspaces/$workspaceId_/settings/$section')({
  validateSearch: billingCheckoutStart,
  beforeLoad: ({ params, location, search: { checkout, interval } }) =>
    enterWorkspaceSettingsById(
      params.workspaceId,
      params.section,
      location.href,
      checkout === undefined ? null : { checkout, ...(interval === undefined ? {} : { interval }) },
    ),
  pendingMs: 0,
  pendingComponent: ShellFrameOutline,
  errorComponent: DoorwayError,
  component: WorkspaceSettingsByIdRoute,
});

function WorkspaceSettingsByIdRoute() {
  const { workspaceId } = Route.useParams();
  return <WorkspaceByIdUnavailable workspaceId={workspaceId} />;
}
