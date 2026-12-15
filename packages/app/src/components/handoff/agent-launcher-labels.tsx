import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';

export function DesktopAppName({ displayName }: { displayName: string }): ReactNode {
  return (
    <span>
      <Trans>{displayName} Desktop</Trans>
    </span>
  );
}

export function OpenDesktopAppLabel({ displayName }: { displayName: string }): ReactNode {
  return (
    <span>
      <Trans>Open {displayName} Desktop</Trans>
    </span>
  );
}

export function AskAgentNameLabel({ agentName }: { agentName: string }): ReactNode {
  return (
    <span>
      <Trans>Ask {agentName}</Trans>
    </span>
  );
}
