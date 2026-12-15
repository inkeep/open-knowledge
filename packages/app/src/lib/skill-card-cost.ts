import {
  estimateSkillCost,
  type SkillCostInput,
  type SkillCostTiers,
} from '@inkeep/openknowledge-core/skills-catalog/skill-cost';

const cache = new Map<string, SkillCostTiers>();

function keyOf(source: string, name: string): string {
  return `${source}::${name}`;
}

export function peekSkillCardCost(source: string, name: string): SkillCostTiers | undefined {
  return cache.get(keyOf(source, name));
}

export function cacheSkillCardCost(source: string, name: string, preview: SkillCostInput): void {
  cache.set(keyOf(source, name), estimateSkillCost(preview));
}

export function clearSkillCardCostCache(): void {
  cache.clear();
}
