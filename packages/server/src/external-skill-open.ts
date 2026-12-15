import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { LocalApiHandlerOutputs, LocalApiInputs } from '@inkeep/openknowledge-core/local-api';
import { registerExternalSkill } from './external-skill-registry.ts';
import { requireSkillName } from './skill-locations.ts';
import { skillRefusal } from './skill-operation-refusal.ts';

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface ExternalSkillBrain {
  readonly contentDir: string;
  documentId(relPath: string): string | undefined;
}

export function openExternalSkill(
  { name, path }: LocalApiInputs['skills']['openExternal'],
  project?: ExternalSkillBrain,
): LocalApiHandlerOutputs['skills']['openExternal'] {
  requireSkillName(name);
  let realDir: string;
  try {
    realDir = realpathSync(path);
  } catch {
    throw skillRefusal(404, 'urn:openknowledge:error:not-found', 'Skill directory not found.');
  }
  if (!statSync(realDir).isDirectory() || !existsSync(resolve(realDir, 'SKILL.md')))
    throw skillRefusal(
      400,
      'urn:openknowledge:error:invalid-request',
      'Not a skill directory (no SKILL.md).',
    );
  const skillMd = resolve(realDir, 'SKILL.md');
  if (project !== undefined) {
    const contentDir = realpathSync(project.contentDir);
    if (within(contentDir, realDir)) {
      const relPath = relative(contentDir, skillMd).split(sep).join('/');
      const id = project.documentId(relPath);
      if (id === undefined)
        throw skillRefusal(
          400,
          'urn:openknowledge:error:excluded-from-brain',
          "This skill is inside the brain, but the brain's ignore rules leave its SKILL.md out, so it can only be previewed. To edit it here, remove it from .gitignore.",
        );
      return { path: relPath, id };
    }
  }
  registerExternalSkill(name, realDir);
  return { path: skillMd, id: null };
}
