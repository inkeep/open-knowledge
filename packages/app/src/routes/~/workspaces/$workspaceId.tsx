import { createFileRoute } from '@tanstack/react-router';
import { DoorwayError } from '@/cloud-web/DoorwayError';
import { enterWorkspaceById } from '@/cloud-web/doorway';
import { ShellFrameOutline } from '@/cloud-web/ShellFrame';
import { WorkspaceArrivalPending } from '@/cloud-web/WorkspaceArrivalPending';
import { WorkspaceByIdUnavailable } from '@/cloud-web/WorkspaceByIdUnavailable';
import { readArrivalReason, workspaceArrivalPath } from '@/lib/workspace-arrival';

export const Route = createFileRoute('/~/workspaces/$workspaceId')({
  validateSearch: (search) => ({ arrival: readArrivalReason(search) ?? undefined }),
  beforeLoad: ({ params, search }) =>
    enterWorkspaceById(
      params.workspaceId,
      search.arrival === undefined
        ? undefined
        : workspaceArrivalPath(params.workspaceId, search.arrival),
    ),
  pendingMs: 0,
  pendingComponent: ShellFrameOutline,
  errorComponent: DoorwayError,
  component: WorkspaceByIdRoute,
});

function WorkspaceByIdRoute() {
  const { workspaceId } = Route.useParams();
  const { arrival } = Route.useSearch();
  const { accountId } = Route.useRouteContext();
  if (arrival !== undefined)
    return (
      <WorkspaceArrivalPending
        key={workspaceId}
        accountId={accountId}
        workspaceId={workspaceId}
        reason={arrival}
      />
    );
  return <WorkspaceByIdUnavailable workspaceId={workspaceId} />;
}
