import { createFileRoute } from '@tanstack/react-router';
import { WorkspaceHome } from '@/cloud-web/WorkspaceHome';

export const Route = createFileRoute('/$workspace/')({
  component: WorkspaceHomeRoute,
});

function WorkspaceHomeRoute() {
  const { workspace } = Route.useParams();
  return <WorkspaceHome alias={workspace} />;
}
