import type { SkillFetchTransports } from './acquire.ts';

export function publicSkillFetchTransports(fetchImpl: typeof fetch): SkillFetchTransports {
  return { registry: fetchImpl, website: { fetch: fetchImpl } };
}
