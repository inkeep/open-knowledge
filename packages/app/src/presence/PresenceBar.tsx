// oxlint-disable ok/no-raw-html-interactive-element -- pre-rule backlog — file uses raw <button>/<input>/<textarea> awaiting shadcn migration; tracked at https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-html-interactive-element
import {
  type AgentPresenceEntry,
  isPresenceSentinelDocName,
} from '@inkeep/openknowledge-core/types/awareness';
import { deriveIconColor, humanCaretColor } from '@inkeep/openknowledge-core/utils/identity';
import { plural, t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  Bird,
  Cat,
  Dog,
  Fish,
  type LucideProps,
  Rabbit,
  Rat,
  Shrimp,
  Snail,
  Squirrel,
  Turtle,
} from 'lucide-react';
import {
  type CSSProperties,
  type FC,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AgentIcon } from '@/components/icons/AgentIcon';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/base-avatar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { revealCaretLabels } from '@/editor/cursor-label-visibility';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useMentionNames } from '@/hooks/use-mention-name';
import { getFollowPrincipalId, subscribeFollowPrincipal } from '@/lib/follow-principal';
import { nameInitial } from '@/lib/name-initial';
import { messageContent, messageText } from '@/lib/named-message';
import { cn } from '@/lib/utils';
import { isAgentAvatarFollowed, toggleAgentAvatarFollow } from './agent-avatar-follow';
import { agentPresenceLabel, agentTooltipName } from './agent-tooltip-name';
import {
  type AgentFollowTarget,
  stopFollowingAgent,
  useFollowedAgent,
} from './follow-target-store';
import type { AwarenessUser } from './identity.ts';
import { PresenceStack } from './PresenceStack';
import { type FollowTarget, useCollaboratorFollow } from './use-collaborator-follow';
import type { AgentParticipant, HumanParticipant, Participant, usePresence } from './use-presence';

export const MAX_PRESENCE_SLOTS = 5;

const AVATAR_RING = 'ring-[color:var(--presence-ring,var(--color-background))]';

type PlacedParticipant = { participant: Participant; crossDoc: boolean };

export function splitVisibleParticipants<T>(
  participants: readonly T[],
  maxSlots: number = MAX_PRESENCE_SLOTS,
): { visible: T[]; remainder: T[] } {
  if (participants.length <= maxSlots) return { visible: [...participants], remainder: [] };
  const avatarSlots = maxSlots - 1;
  return {
    visible: participants.slice(0, avatarSlots),
    remainder: participants.slice(avatarSlots),
  };
}

const ANIMAL_ICON_MAP: Record<string, FC<LucideProps>> = {
  Bird,
  Cat,
  Dog,
  Fish,
  Mouse: Rat,
  Rabbit,
  Shrimp,
  Snail,
  Squirrel,
  Turtle,
};

export const ANIMAL_ICON_NAMES = Object.freeze(Object.keys(ANIMAL_ICON_MAP));

type HumanAvatarKind = { kind: 'initials' } | { kind: 'animal'; animal: string };

export function pickHumanAvatarKind(
  user: Pick<AwarenessUser, 'name' | 'principalId'>,
): HumanAvatarKind {
  const hasPrincipalId = typeof user.principalId === 'string' && user.principalId.length > 0;
  if (hasPrincipalId) return { kind: 'initials' };
  const animal = user.name.split(' ')[1];
  if (animal && Object.hasOwn(ANIMAL_ICON_MAP, animal)) {
    return { kind: 'animal', animal };
  }
  return { kind: 'initials' };
}

function isFollowedParticipant(
  participant: HumanParticipant,
  target: FollowTarget | null,
): boolean {
  if (!target) return false;
  return participant.user.principalId
    ? participant.user.principalId === target.user.principalId
    : participant.user.tabId === target.user.tabId;
}

export function humanParticipantKey(participant: HumanParticipant): string {
  return participant.user.principalId
    ? `principal:${participant.user.principalId}`
    : `client:${participant.clientId}`;
}

function HumanAvatar({
  participant,
  following,
  onToggleFollow,
}: {
  participant: HumanParticipant;
  following: boolean;
  onToggleFollow: (participant: HumanParticipant) => void;
}) {
  const { readOnlyDocument } = useDocumentContext();
  const followEnabled = readOnlyDocument === undefined;
  const { user } = participant;
  const avatarKind = pickHumanAvatarKind(user);
  const AnimalIcon = avatarKind.kind === 'animal' ? ANIMAL_ICON_MAP[avatarKind.animal] : undefined;
  const iconColor = deriveIconColor(user.color);
  const userName = user.name;
  const showCaretLabel = () => revealCaretLabels(user);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-presence-badge="human"
            data-presence-key={humanParticipantKey(participant)}
            data-presence-current-doc={participant.currentDoc ?? undefined}
            data-presence-following={following ? 'true' : undefined}
            aria-label={
              followEnabled
                ? following
                  ? t`Stop following ${userName}`
                  : t`Follow ${userName}`
                : userName
            }
            aria-pressed={followEnabled ? following : undefined}
            className={cn(
              'inline-flex size-7 shrink-0 items-center justify-center rounded-full ring-2',
              followEnabled ? 'cursor-pointer' : 'cursor-default',
              AVATAR_RING,
            )}
            style={
              {
                backgroundColor: user.color,
                '--presence-fill': user.color,
                '--presence-caret': humanCaretColor(user.color),
              } as CSSProperties
            }
            onFocus={showCaretLabel}
            onPointerEnter={showCaretLabel}
            onClick={() => {
              showCaretLabel();
              if (followEnabled) onToggleFollow(participant);
            }}
          />
        }
      >
        <Avatar className="size-full after:hidden">
          {user.image === undefined ? null : (
            <AvatarImage src={user.image} alt="" referrerPolicy="no-referrer" />
          )}
          <AvatarFallback className="bg-transparent">
            {AnimalIcon ? (
              <AnimalIcon size={18} color={iconColor} strokeWidth={1.5} />
            ) : (
              <span
                className="font-sans font-normal text-sm leading-none"
                style={{ color: iconColor }}
              >
                {nameInitial(userName) || '?'}
              </span>
            )}
          </AvatarFallback>
        </Avatar>
      </TooltipTrigger>
      <TooltipContent>{userName}</TooltipContent>
    </Tooltip>
  );
}

export const WRITING_PULSE_MIN_MS = 600;

function useWritingPulse(mode: AgentPresenceEntry['mode']): boolean {
  const [held, setHeld] = useState(mode === 'writing');
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (mode === 'writing') {
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      setHeld(true);
      return;
    }
    if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current);
    clearTimerRef.current = setTimeout(() => {
      clearTimerRef.current = null;
      setHeld(false);
    }, WRITING_PULSE_MIN_MS);
    return () => {
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, [mode]);

  return held;
}

type ToggleAgentFollow = (participant: AgentParticipant, name: string) => void;

function AgentAvatar({
  participant,
  crossDoc,
  following,
  onToggleFollow,
}: {
  participant: AgentParticipant;
  crossDoc: boolean;
  following: boolean;
  onToggleFollow: ToggleAgentFollow;
}) {
  const { t } = useLingui();
  const { presence } = participant;
  const { principalId } = presence;
  const owners = useMentionNames(principalId !== undefined);
  const label = agentPresenceLabel(
    presence,
    principalId === undefined ? undefined : owners.nameOf(principalId),
  );
  const userName = messageText(label);
  const heldWriting = useWritingPulse(presence.mode);
  const writing = !crossDoc && heldWriting;

  const realCurrentDoc =
    presence.currentDoc && !isPresenceSentinelDocName(presence.currentDoc)
      ? presence.currentDoc
      : null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-presence-badge="agent"
            data-presence-key={participant.agentId}
            data-presence-mode={presence.mode}
            data-presence-crossdoc={crossDoc ? 'true' : undefined}
            data-presence-following={following ? 'true' : undefined}
            aria-label={t`Follow ${userName}`}
            aria-pressed={following}
            className={cn(
              'inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full ring-2',
              AVATAR_RING,
              writing && 'ring-primary/40 motion-safe:animate-pulse',
            )}
            style={{ backgroundColor: presence.color }}
            onClick={() => onToggleFollow(participant, agentTooltipName(presence))}
          >
            <AgentIcon
              icon={presence.icon}
              width={16}
              height={16}
              className="text-white"
              aria-hidden
            />
          </button>
        }
      />
      <TooltipContent className="flex flex-col gap-0.5">
        <span className="font-medium">{messageContent(label)}</span>
        {crossDoc && realCurrentDoc ? (
          <span className="text-xs text-muted-foreground">
            <Trans>editing [[{realCurrentDoc}]]</Trans>
          </span>
        ) : null}
      </TooltipContent>
    </Tooltip>
  );
}

function OverflowChip({
  remainder,
  followTarget,
  onToggleFollow,
  agentTarget,
  ownPrincipalId,
  onToggleAgentFollow,
}: {
  remainder: PlacedParticipant[];
  followTarget: FollowTarget | null;
  onToggleFollow: (participant: HumanParticipant) => void;
  agentTarget: AgentFollowTarget | null;
  ownPrincipalId: string | null;
  onToggleAgentFollow: ToggleAgentFollow;
}) {
  const count = remainder.length;
  const overflowLabel = plural(count, { one: '# more participant', other: '# more participants' });
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-slot="presence-overflow"
            data-presence-key="overflow"
            className={cn(
              'inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-muted font-medium text-foreground text-xs ring-2',
              AVATAR_RING,
            )}
            aria-label={overflowLabel}
          />
        }
      >
        +{count}
      </PopoverTrigger>
      <PopoverContent aria-label={overflowLabel} align="end" className="w-auto max-w-xs p-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {remainder.map(({ participant, crossDoc }) =>
            renderParticipant(
              participant,
              crossDoc,
              followTarget,
              onToggleFollow,
              agentTarget,
              ownPrincipalId,
              onToggleAgentFollow,
            ),
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function renderParticipant(
  p: Participant,
  crossDoc: boolean,
  followTarget: FollowTarget | null,
  onToggleFollow: (participant: HumanParticipant) => void,
  agentTarget: AgentFollowTarget | null,
  ownPrincipalId: string | null,
  onToggleAgentFollow: ToggleAgentFollow,
) {
  if (p.kind === 'human') {
    return (
      <HumanAvatar
        key={humanParticipantKey(p)}
        participant={p}
        following={isFollowedParticipant(p, followTarget)}
        onToggleFollow={onToggleFollow}
      />
    );
  }
  return (
    <AgentAvatar
      key={p.agentId}
      participant={p}
      crossDoc={crossDoc}
      following={isAgentAvatarFollowed(p, agentTarget, ownPrincipalId)}
      onToggleFollow={onToggleAgentFollow}
    />
  );
}

export function PresenceBar({ current, crossDoc }: ReturnType<typeof usePresence>) {
  const { activeProvider, activeDocName, systemProvider, openDocument, readOnlyDocument } =
    useDocumentContext();
  const {
    target: followTarget,
    startFollowing,
    stopFollowing,
  } = useCollaboratorFollow({
    enabled: readOnlyDocument === undefined,
    activeProvider,
    systemProvider,
    activeDocName,
    openDocument,
  });
  const agentTarget = useFollowedAgent();
  const ownPrincipalId = useSyncExternalStore(
    subscribeFollowPrincipal,
    getFollowPrincipalId,
    getFollowPrincipalId,
  );
  const togglePersonFollow = (participant: HumanParticipant) => {
    stopFollowingAgent();
    startFollowing(participant);
  };
  const toggleAgentFollow: ToggleAgentFollow = (participant, name) =>
    toggleAgentAvatarFollow(participant, name, agentTarget, ownPrincipalId, stopFollowing);

  const participants: PlacedParticipant[] = [
    ...current.map((participant) => ({ participant, crossDoc: false })),
    ...crossDoc.map((participant) => ({ participant, crossDoc: true })),
  ];
  const { visible, remainder } = splitVisibleParticipants(participants);

  return (
    <PresenceStack empty={participants.length === 0}>
      {visible.map(({ participant, crossDoc: isCrossDoc }) =>
        renderParticipant(
          participant,
          isCrossDoc,
          followTarget,
          togglePersonFollow,
          agentTarget,
          ownPrincipalId,
          toggleAgentFollow,
        ),
      )}
      {remainder.length > 0 ? (
        <OverflowChip
          remainder={remainder}
          followTarget={followTarget}
          onToggleFollow={togglePersonFollow}
          agentTarget={agentTarget}
          ownPrincipalId={ownPrincipalId}
          onToggleAgentFollow={toggleAgentFollow}
        />
      ) : null}
    </PresenceStack>
  );
}
