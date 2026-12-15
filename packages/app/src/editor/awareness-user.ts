import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import type { Identity } from '@inkeep/openknowledge-core/types/identity';
import {
  asHumanColor,
  colorFromSeed,
  formatPresenceLabel,
  HUMAN_COLORS,
} from '@inkeep/openknowledge-core/utils/identity';
import type { PrincipalIdentity } from '@/lib/principal-identity';

type AwarenessUserPayload = AwarenessUser & { type: 'human' };

interface EditorAwarenessState {
  user: AwarenessUserPayload;
  lastActiveAt: number;
}

interface BuildAwarenessUserInput {
  principal: PrincipalIdentity | null;
  identity: Identity;
}

function presenceColor(color: string): string {
  return asHumanColor(color) ?? colorFromSeed(color, HUMAN_COLORS);
}

export function buildEditorAwarenessState(
  user: AwarenessUserPayload,
  isSourceMode: boolean,
  lastActiveAt: number,
): EditorAwarenessState | null {
  return isSourceMode ? null : { user, lastActiveAt };
}

export function buildAwarenessUser({
  principal,
  identity,
}: BuildAwarenessUserInput): AwarenessUserPayload {
  if (principal && (principal.source === 'git_config' || principal.source === 'authenticated')) {
    const color = colorFromSeed(principal.id, HUMAN_COLORS);
    return {
      type: 'human' as const,
      name: formatPresenceLabel(principal.displayName),
      color,
      coeditor: identity.coeditor,
      tabId: identity.tabId,
      principalId: principal.id,
    };
  }
  if (principal && principal.source === 'synthesized') {
    const color = colorFromSeed(principal.id, HUMAN_COLORS);
    return {
      type: 'human' as const,
      name: identity.name,
      color,
      coeditor: identity.coeditor,
      tabId: identity.tabId,
    };
  }
  const color = presenceColor(identity.color);
  return {
    type: 'human' as const,
    name: identity.name,
    color,
    coeditor: identity.coeditor,
    tabId: identity.tabId,
  };
}
