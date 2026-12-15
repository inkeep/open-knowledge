import { type ExternalSkillBrain, openExternalSkill } from '../external-skill-open.ts';
import type { LocalSkillsApiDeps } from './skills.ts';

export function createExternalSkillProcedures(
  brain: ExternalSkillBrain,
): Pick<LocalSkillsApiDeps, 'editExternal'> {
  return { editExternal: (input) => openExternalSkill(input, brain) };
}
