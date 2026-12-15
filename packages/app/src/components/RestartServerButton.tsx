import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { Button } from '@/components/ui/base-button';
import '@/lib/desktop-bridge-types';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { restartCollabServer, showServerRestartFailure } from '@/lib/restart-collab-server';

export function RestartServerButton({
  className,
  primary = false,
}: {
  className?: string;
  primary?: boolean;
}) {
  const [restarting, setRestarting] = useState(false);
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (!bridge) return null;
  if (!brainCapabilities().restartServer) return null;

  return (
    <Button
      variant={primary ? 'default' : 'outline-mono'}
      size="sm"
      className={className}
      disabled={restarting}
      onClick={() => {
        setRestarting(true);
        restartCollabServer(bridge)
          .then((result) => {
            if (!result.ok) showServerRestartFailure(result.message);
          })
          .catch(() => {})
          .finally(() => setRestarting(false));
      }}
    >
      <Trans>Restart server</Trans>
    </Button>
  );
}
