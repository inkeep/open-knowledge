import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { useSyncExternalStore } from 'react';
import { thisComputerClients } from '@/lib/data/clients/installed-clients';
import { hasServerSkillMoves, subscribeServerSkillMoves } from '@/lib/server-skill-moves';
import { SKILL_SCOPE_ORDER } from '@/lib/skill-scope';

export function deviceSkills(): LocalEndpointClient['device']['skills'] | null {
  return thisComputerClients()?.api.device.skills ?? null;
}

export function deviceDetectedSkills(): LocalEndpointClient['device']['detectedSkills'] | null {
  return thisComputerClients()?.api.device.detectedSkills ?? null;
}

export function machineSkillsHidden(): boolean {
  return deviceSkills() === null;
}

const BRAIN_ONLY: readonly SkillScope[] = ['project'];

export function useAddableSkillScopes(): readonly SkillScope[] {
  return machineSkillsHidden() ? BRAIN_ONLY : SKILL_SCOPE_ORDER;
}

export function useDetectedSkillsEditable(): boolean {
  return useSyncExternalStore(subscribeServerSkillMoves, hasServerSkillMoves, hasServerSkillMoves);
}
