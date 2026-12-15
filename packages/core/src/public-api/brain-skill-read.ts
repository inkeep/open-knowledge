import type { PublicApiClient } from './client.ts';
import type { BrainSkill } from './families/skills/brain-skills.ts';

type SkillReads = Pick<PublicApiClient['brains']['skills'], 'get'>;
type SkillReadInput = Parameters<SkillReads['get']>[0];
type SkillReadOptions = Parameters<SkillReads['get']>[1];

export class SkillContentMissingError extends Error {
  constructor(name: string) {
    super(`The server answered the skill read for ${name} without its content.`);
    this.name = 'SkillContentMissingError';
  }
}

export async function readBrainSkill(
  skills: SkillReads,
  input: SkillReadInput,
  options?: SkillReadOptions,
): Promise<BrainSkill> {
  const skill = await skills.get(input, options);
  if (input.includeContent === true && skill.files === undefined)
    throw new SkillContentMissingError(skill.name);
  return skill;
}
