import { deriveIconColor } from '@inkeep/openknowledge-core/utils/identity';
import { Trans, useLingui } from '@lingui/react/macro';
import { XIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { useMentionNames } from '@/hooks/use-mention-name';
import { isCloudHost } from '@/lib/brain-capabilities';
import { messageContent, messageText } from '@/lib/named-message';
import { agentPresenceLabel } from './agent-tooltip-name';
import {
  type AgentFollowTarget,
  requestStopFollowing,
  useFollowedAgent,
  useFollowTarget,
} from './follow-target-store';

interface FollowedTarget {
  readonly name: string;
  readonly shownName: ReactNode;
  readonly color: string;
  readonly currentDoc: string | null;
}

export function FollowFrame() {
  const person = useFollowTarget();
  const agent = useFollowedAgent();
  if (person !== null) {
    return (
      <FollowIndicator
        followed={{
          name: person.user.name,
          shownName: renderEntityName(person.user.name),
          color: person.user.color,
          currentDoc: person.currentDoc,
        }}
      />
    );
  }
  if (agent === null) return null;
  return <AgentFollowIndicator agent={agent} />;
}

function AgentFollowIndicator({ agent }: { agent: AgentFollowTarget }) {
  const shown = agent.shown ?? { displayName: agent.name, icon: '' };
  const ownerId = agent.shown?.principalId ?? agent.principalId;
  const owners = useMentionNames(ownerId !== undefined && isCloudHost());
  const label = agentPresenceLabel(
    shown,
    ownerId === undefined ? undefined : owners.nameOf(ownerId),
  );
  return (
    <FollowIndicator
      followed={{ ...agent, name: messageText(label), shownName: messageContent(label) }}
    />
  );
}

function FollowIndicator({ followed }: { followed: FollowedTarget }) {
  const { t } = useLingui();
  const userName = followed.name;
  const color = followed.color;

  return (
    <>
      <div
        data-follow-frame=""
        aria-hidden
        className="pointer-events-none absolute inset-0 z-50 rounded-[inherit] border-2"
        style={{ borderColor: color }}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-follow-pill=""
        data-follow-target-doc={followed.currentDoc ?? undefined}
        aria-label={t`Stop following ${userName}`}
        className="follow-pill z-50 h-6 max-w-64 gap-1.5 rounded-full border-2 px-3 font-medium text-xs hover:brightness-95"
        style={{ backgroundColor: color, borderColor: color, color: deriveIconColor(color) }}
        onClick={requestStopFollowing}
      >
        <span className="truncate">
          <Trans>Following {followed.shownName}</Trans>
        </span>
        <XIcon aria-hidden className="size-3.5 shrink-0" />
      </Button>
      <span role="status" className="sr-only">
        <Trans>Following {followed.shownName}</Trans>
      </span>
    </>
  );
}
