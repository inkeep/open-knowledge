import { createFileRoute } from '@tanstack/react-router';
import { PageNotFound } from '@/cloud-web/PageNotFound';

export const Route = createFileRoute('/$workspace/~/$')({
  component: PageNotFound,
});
