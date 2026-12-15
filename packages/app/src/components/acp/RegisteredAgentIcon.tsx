import { iconFromClientName } from '@inkeep/openknowledge-core/utils/identity';
import { Bot } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import { cn } from '@/lib/utils';

export function RegisteredAgentIcon({
  agentId,
  iconUrl,
  className,
}: {
  agentId: string;
  iconUrl?: string;
  className?: string;
}): ReactNode {
  const [failed, setFailed] = useState(false);
  if (iconFromClientName(agentId) !== 'bot') {
    return (
      <NamedAgentIcon
        agentName={agentId}
        className={cn('shrink-0', className)}
        aria-hidden="true"
      />
    );
  }
  if (iconUrl === undefined || failed) {
    return <Bot className={cn('shrink-0 text-muted-foreground', className)} aria-hidden="true" />;
  }
  return (
    <img
      src={iconUrl}
      alt=""
      aria-hidden="true"
      className={cn('shrink-0 rounded dark:invert', className)}
      onError={() => setFailed(true)}
    />
  );
}
