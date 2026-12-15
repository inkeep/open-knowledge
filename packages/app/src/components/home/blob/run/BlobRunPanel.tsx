import { useLingui } from '@lingui/react/macro';
import { X } from 'lucide-react';
import { useEffect } from 'react';
import { OkBlobRunner } from '@/components/blob-run/OkBlobRunner';
import { Button } from '@/components/ui/base-button';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';

function closeRun(onClose: () => void) {
  onClose();
  triggerOrArrivalHeading(null)?.focus({ preventScroll: true });
}

export function BlobRunPanel({ onClose }: { onClose: () => void }) {
  const { t } = useLingui();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isOverlayLayerOpen()) return;
      closeRun(onClose);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      data-testid="home-blob-run"
      className="relative rounded-xl border border-border bg-card px-4 pt-10 pb-4"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t`Close Blob Run`}
        onClick={() => closeRun(onClose)}
        className="absolute end-2 top-2"
      >
        <X aria-hidden="true" />
      </Button>
      <OkBlobRunner autoStart />
    </div>
  );
}
