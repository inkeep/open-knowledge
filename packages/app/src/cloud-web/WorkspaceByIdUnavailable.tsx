import { workspacePathById } from '@inkeep/openknowledge-core/notifications-api';
import { WorkspaceNotAvailablePage } from './WorkspaceGate';

export function WorkspaceByIdUnavailable({ workspaceId }: { workspaceId: string }) {
  return (
    <WorkspaceNotAvailablePage arrivalPath={workspacePathById(workspaceId)} workspaceAlias={null} />
  );
}
