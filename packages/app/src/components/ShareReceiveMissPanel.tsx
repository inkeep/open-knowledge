import { Trans } from '@lingui/react/macro';
import { FolderOpen } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { Button } from '@/components/ui/base-button';
import { pushRoute } from '@/lib/app-route';
import { hashFromFolderPath } from '@/lib/doc-hash';
import type { PendingReceiveNav } from '@/lib/share/pending-receive-nav-store';

export function ShareReceiveMissPanel({ nav }: { nav: PendingReceiveNav }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const messageId = useId();
  const path = nav.path;

  useEffect(() => {
    buttonRef.current?.focus();
  }, []);

  function browseFolder(): void {
    const index = nav.path.lastIndexOf('/');
    pushRoute(hashFromFolderPath(index === -1 ? '' : nav.path.slice(0, index)));
  }

  return (
    <div
      data-testid="share-receive-miss-panel"
      className="flex h-full flex-col items-center justify-center gap-6 p-8 text-center"
    >
      <p id={messageId} className="w-full max-w-md break-words text-balance">
        {nav.kind === 'folder' ? (
          <Trans>Folder {path} could not be found.</Trans>
        ) : (
          <Trans>Document {path} could not be found.</Trans>
        )}
      </p>
      <Button ref={buttonRef} variant="outline" aria-describedby={messageId} onClick={browseFolder}>
        <FolderOpen className="size-4" aria-hidden="true" />
        <Trans>Browse folder</Trans>
      </Button>
    </div>
  );
}
