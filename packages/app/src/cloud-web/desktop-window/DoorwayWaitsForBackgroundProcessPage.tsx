import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { BackgroundProcessUnavailablePage } from './BackgroundProcessUnavailablePage';
import { useBackgroundProcessNeedsYou } from './background-process-message';

export function DoorwayWaitsForBackgroundProcessPage({
  arrivalPath = null,
}: {
  arrivalPath?: string | null;
}) {
  const router = useRouter();
  const needsYou = useBackgroundProcessNeedsYou();
  useEffect(() => {
    if (!needsYou) void router.invalidate();
  }, [needsYou, router]);
  return <BackgroundProcessUnavailablePage arrivalPath={arrivalPath} />;
}
