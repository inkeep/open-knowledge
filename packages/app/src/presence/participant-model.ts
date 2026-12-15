import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { agentTooltipName } from './agent-tooltip-name.ts';
import type { AwarenessUser } from './identity.ts';

export interface HumanParticipant {
  kind: 'human';
  clientId: number;
  user: AwarenessUser;
  tabCount: number;
  currentDoc: string | null;
  lastActiveAt: number;
}

export interface AgentParticipant {
  kind: 'agent';
  agentId: string;
  presence: AgentPresenceEntry;
}

export type Participant = HumanParticipant | AgentParticipant;

export interface PresenceGroups {
  current: Participant[];
  crossDoc: Participant[];
}

function compareStableStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function humanStableId(participant: HumanParticipant): string {
  return participant.user.principalId || participant.user.tabId;
}

function compareHumans(a: HumanParticipant, b: HumanParticipant): number {
  return (
    a.user.name.localeCompare(b.user.name) ||
    compareStableStrings(humanStableId(a), humanStableId(b))
  );
}

function compareAgents(a: AgentParticipant, b: AgentParticipant): number {
  return (
    agentTooltipName(a.presence).localeCompare(agentTooltipName(b.presence)) ||
    compareStableStrings(a.agentId, b.agentId)
  );
}

export function sortParticipantsByStableIdentity(participants: Participant[]): Participant[] {
  const humans: HumanParticipant[] = [];
  const agents: AgentParticipant[] = [];
  for (const participant of participants) {
    if (participant.kind === 'human') humans.push(participant);
    else agents.push(participant);
  }
  return [...humans.sort(compareHumans), ...agents.sort(compareAgents)];
}

export function orderPresenceGroups(groups: PresenceGroups): PresenceGroups {
  return {
    current: sortParticipantsByStableIdentity(groups.current),
    crossDoc: sortParticipantsByStableIdentity(groups.crossDoc),
  };
}

export function participantsEqual(a: Participant[], b: Participant[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.kind !== y.kind) return false;
    if (x.kind === 'human' && y.kind === 'human') {
      if (
        x.clientId !== y.clientId ||
        x.tabCount !== y.tabCount ||
        x.currentDoc !== y.currentDoc ||
        x.lastActiveAt !== y.lastActiveAt
      ) {
        return false;
      }
      const u = x.user;
      const v = y.user;
      if (
        u.name !== v.name ||
        u.color !== v.color ||
        u.icon !== v.icon ||
        u.image !== v.image ||
        u.principalId !== v.principalId ||
        u.tabId !== v.tabId
      ) {
        return false;
      }
    } else if (x.kind === 'agent' && y.kind === 'agent') {
      if (x.agentId !== y.agentId) return false;
      const p = x.presence;
      const q = y.presence;
      if (
        p.displayName !== q.displayName ||
        p.icon !== q.icon ||
        p.color !== q.color ||
        p.currentDoc !== q.currentDoc ||
        p.mode !== q.mode ||
        p.principalId !== q.principalId
      ) {
        return false;
      }
    }
  }
  return true;
}

export function dedupeHumansByPrincipalId(humans: HumanParticipant[]): HumanParticipant[] {
  const groups = new Map<string, HumanParticipant[]>();
  for (const h of humans) {
    const pid = h.user.principalId;
    if (typeof pid === 'string' && pid.length > 0) {
      const g = groups.get(pid);
      if (g) g.push(h);
      else groups.set(pid, [h]);
    }
  }

  const reps = new Map<string, { repClientId: number; count: number }>();
  for (const [pid, group] of groups) {
    const repClientId = group.reduce((rep, human) => {
      if (human.lastActiveAt > rep.lastActiveAt) return human;
      if (human.lastActiveAt === rep.lastActiveAt && human.clientId < rep.clientId) return human;
      return rep;
    }).clientId;
    reps.set(pid, { repClientId, count: group.length });
  }

  const result: HumanParticipant[] = [];
  for (const h of humans) {
    const pid = h.user.principalId;
    if (typeof pid === 'string' && pid.length > 0) {
      const info = reps.get(pid);
      if (info && info.repClientId === h.clientId) {
        result.push({ ...h, tabCount: info.count });
      }
    } else {
      result.push({ ...h, tabCount: 1 });
    }
  }

  return result;
}
