import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { useEffect, useState } from 'react';
import {
  type AgentPresenceAwareness,
  hasAgentPresenceShape,
  pickAgentsForDoc,
} from '@/lib/agent-presence';
import type { AwarenessUser } from './identity.ts';
import {
  type AgentParticipant,
  dedupeHumansByPrincipalId,
  type HumanParticipant,
  orderPresenceGroups,
  type PresenceGroups,
  participantsEqual,
} from './participant-model.ts';

export type { AgentParticipant, HumanParticipant, Participant } from './participant-model.ts';

const TTL_TICK_MS = 1_000;

let warnedOnMalformedAwareness = false;

function awarenessTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function isSelfAwarenessEntry(args: {
  readonly entryPrincipalId: string | undefined;
  readonly entryClientId: number;
  readonly localPrincipalId: string | null;
  readonly localClientId: number | null;
}): boolean {
  if (args.localPrincipalId && args.entryPrincipalId === args.localPrincipalId) return true;
  if (!args.localPrincipalId && args.entryClientId === args.localClientId) return true;
  return false;
}

export function usePresence(
  activeProvider: HocuspocusProvider | null,
  systemProvider: HocuspocusProvider | null,
  activeDocName: string | null,
): PresenceGroups {
  const [state, setState] = useState<PresenceGroups>({
    current: [],
    crossDoc: [],
  });

  useEffect(() => {
    const activeAwareness = activeProvider?.awareness;
    const rawSystemAwareness: unknown = systemProvider?.awareness;
    let systemAwareness: AgentPresenceAwareness | undefined;
    if (rawSystemAwareness === undefined || rawSystemAwareness === null) {
      systemAwareness = undefined;
    } else if (hasAgentPresenceShape(rawSystemAwareness)) {
      systemAwareness = rawSystemAwareness;
    } else {
      systemAwareness = undefined;
      if (!warnedOnMalformedAwareness) {
        warnedOnMalformedAwareness = true;
        console.warn(
          '[agent-presence] __system__ provider awareness missing getStates() — presence bar will render without agent peers',
        );
      }
    }

    const compute = (): void => {
      const localState = activeAwareness?.getLocalState() as { user?: AwarenessUser } | undefined;
      const systemLocalState = systemProvider?.awareness?.getLocalState() as
        | { humanPresence?: { user?: AwarenessUser } }
        | undefined;
      const localPrincipalId =
        systemLocalState?.humanPresence?.user?.principalId ?? localState?.user?.principalId ?? null;
      const localTabId =
        systemLocalState?.humanPresence?.user?.tabId ?? localState?.user?.tabId ?? null;
      const localClientId = activeAwareness?.clientID ?? null;

      const humans: HumanParticipant[] = [];
      if (activeAwareness) {
        for (const [clientId, rawState] of activeAwareness.getStates().entries()) {
          const s = rawState as Record<string, unknown>;
          if (!s.user || typeof s.user !== 'object') continue;
          const user = s.user as AwarenessUser;
          if (user.type !== 'human') continue;
          if (
            isSelfAwarenessEntry({
              entryPrincipalId: user.principalId,
              entryClientId: clientId,
              localPrincipalId,
              localClientId,
            })
          ) {
            continue;
          }
          humans.push({
            kind: 'human',
            clientId,
            user,
            tabCount: 1,
            currentDoc: activeDocName,
            lastActiveAt: awarenessTimestamp(s.lastActiveAt),
          });
        }
      }
      const currentHumans = dedupeHumansByPrincipalId(humans);
      const currentPrincipalIds = new Set(
        currentHumans.flatMap((human) => (human.user.principalId ? [human.user.principalId] : [])),
      );
      const currentTabIds = new Set(currentHumans.map((human) => human.user.tabId));

      const systemCurrentHumans: HumanParticipant[] = [];
      const systemCrossDocHumans: HumanParticipant[] = [];
      const systemClientId = systemProvider?.awareness?.clientID ?? null;
      if (systemProvider?.awareness) {
        for (const [clientId, rawState] of systemProvider.awareness.getStates().entries()) {
          const s = rawState as Record<string, unknown>;
          if (!s.humanPresence || typeof s.humanPresence !== 'object') continue;
          const presence = s.humanPresence as Record<string, unknown>;
          if (!presence.user || typeof presence.user !== 'object') continue;
          const user = presence.user as AwarenessUser;
          if (user.type !== 'human') continue;
          if (
            isSelfAwarenessEntry({
              entryPrincipalId: user.principalId,
              entryClientId: clientId,
              localPrincipalId,
              localClientId: systemClientId,
            }) ||
            (localTabId !== null && user.tabId === localTabId)
          ) {
            continue;
          }
          const participant: HumanParticipant = {
            kind: 'human',
            clientId,
            user,
            tabCount: 1,
            currentDoc: typeof presence.currentDoc === 'string' ? presence.currentDoc : null,
            lastActiveAt: awarenessTimestamp(presence.lastActiveAt),
          };
          if (presence.currentDoc === activeDocName) systemCurrentHumans.push(participant);
          else systemCrossDocHumans.push(participant);
        }
      }

      const extraCurrentHumans = systemCurrentHumans.filter(
        (human) =>
          !currentTabIds.has(human.user.tabId) &&
          (!human.user.principalId || !currentPrincipalIds.has(human.user.principalId)),
      );
      const allCurrentHumans = dedupeHumansByPrincipalId([...currentHumans, ...extraCurrentHumans]);
      const allCurrentPrincipalIds = new Set(
        allCurrentHumans.flatMap((human) =>
          human.user.principalId ? [human.user.principalId] : [],
        ),
      );
      const allCurrentTabIds = new Set(allCurrentHumans.map((human) => human.user.tabId));
      const crossDocHumans = dedupeHumansByPrincipalId(
        systemCrossDocHumans.filter(
          (human) =>
            !allCurrentTabIds.has(human.user.tabId) &&
            (!human.user.principalId || !allCurrentPrincipalIds.has(human.user.principalId)),
        ),
      );

      const now = Date.now();
      const { current: currentAgents, crossDoc: crossDocAgents } = systemAwareness
        ? pickAgentsForDoc(systemAwareness, activeDocName, now)
        : { current: [], crossDoc: [] };

      const toParticipant = ({
        agentId,
        entry,
      }: {
        agentId: string;
        entry: AgentPresenceEntry;
      }): AgentParticipant => ({
        kind: 'agent',
        agentId,
        presence: entry,
      });
      const currentAgentParticipants: AgentParticipant[] = currentAgents.map(toParticipant);
      const crossDocAgentParticipants: AgentParticipant[] = crossDocAgents.map(toParticipant);

      const next = orderPresenceGroups({
        current: [...allCurrentHumans, ...currentAgentParticipants],
        crossDoc: [...crossDocHumans, ...crossDocAgentParticipants],
      });
      setState((prev) => {
        if (
          participantsEqual(prev.current, next.current) &&
          participantsEqual(prev.crossDoc, next.crossDoc)
        ) {
          return prev;
        }
        return next;
      });
    };

    compute();

    const handleActive = (): void => compute();
    const handleSystem = (): void => compute();
    activeAwareness?.on('change', handleActive);
    systemProvider?.awareness?.on('change', handleSystem);

    const interval = setInterval(compute, TTL_TICK_MS);

    return () => {
      activeAwareness?.off('change', handleActive);
      systemProvider?.awareness?.off('change', handleSystem);
      clearInterval(interval);
    };
  }, [activeProvider, systemProvider, activeDocName]);

  return state;
}
