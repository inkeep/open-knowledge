import { Trans } from '@lingui/react/macro';
import { type ReactElement, useEffect, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { getMountAbortController, subscribeMountStalled } from '@/editor/mount-promise';

interface MountStalledAffordanceProps {
  documentPath: string;
}

export function MountStalledAffordance({
  documentPath,
}: MountStalledAffordanceProps): ReactElement | null {
  const [stalledDocs, setStalledDocs] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const unsubscribe = subscribeMountStalled((stalledPath) => {
      setStalledDocs((prev) => {
        if (prev.has(stalledPath)) return prev;
        const next = new Set(prev);
        next.add(stalledPath);
        return next;
      });
    });
    return unsubscribe;
  }, []);

  if (!stalledDocs.has(documentPath)) return null;

  function handleCancel(): void {
    const controller = getMountAbortController(documentPath);
    controller?.abort();
    setStalledDocs((prev) => {
      if (!prev.has(documentPath)) return prev;
      const next = new Set(prev);
      next.delete(documentPath);
      return next;
    });
  }

  return (
    <div className="absolute inset-x-0 bottom-8 z-20 flex justify-center text-xs text-muted-foreground">
      <span>
        <Trans>Still loading</Trans>
      </span>
      <Button variant="link" size="sm" className="h-auto px-2 py-0 text-xs" onClick={handleCancel}>
        <Trans>Cancel</Trans>
      </Button>
    </div>
  );
}
