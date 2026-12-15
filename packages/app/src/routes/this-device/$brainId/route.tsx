import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import { createFileRoute, type NotFoundRouteProps, notFound } from '@tanstack/react-router';
import { LocalBrainOpenPage } from '@/cloud-web/desktop-window/LocalBrainOpenPage';
import { LocalBrainUnopenable } from '@/cloud-web/desktop-window/LocalBrainUnopenable';
import { PageNotFound } from '@/cloud-web/PageNotFound';
import { brainSettingsSearch } from '@/lib/brain-settings-address';

const UNOPENABLE_BRAIN_ID = 'unopenable-brain-id';

export const Route = createFileRoute('/this-device/$brainId')({
  validateSearch: brainSettingsSearch,
  beforeLoad: ({ context, params }) => {
    if (context.clients.thisComputer === null) throw notFound();
    const deviceBrainId = parseDeviceBrainId(params.brainId);
    if (deviceBrainId === undefined || !isSafePathSegment(deviceBrainId))
      throw notFound({ data: UNOPENABLE_BRAIN_ID });
    return { deviceBrainId };
  },
  notFoundComponent: LocalBrainNotFound,
  component: LocalBrainRoute,
});

function LocalBrainNotFound({ data }: NotFoundRouteProps) {
  return data === UNOPENABLE_BRAIN_ID ? <LocalBrainUnopenable /> : <PageNotFound />;
}

function LocalBrainRoute() {
  const { deviceBrainId } = Route.useRouteContext();
  return <LocalBrainOpenPage key={deviceBrainId} brainId={deviceBrainId} />;
}
