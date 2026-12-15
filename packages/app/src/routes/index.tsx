import { createFileRoute } from '@tanstack/react-router';
import { DoorwayError } from '@/cloud-web/DoorwayError';
import { enterByTheDoorway } from '@/cloud-web/doorway';
import { ShellDoorwayOutline } from '@/cloud-web/ShellFrame';

export const Route = createFileRoute('/')({
  beforeLoad: enterByTheDoorway,
  pendingMs: 0,
  pendingComponent: ShellDoorwayOutline,
  errorComponent: DoorwayError,
});
