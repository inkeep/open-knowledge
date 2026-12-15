import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  OPENKNOWLEDGE_DIR,
  parseFrontmatterRecord,
  SKILLS_STORE_DIRNAME,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { extractActorIdentity } from './extract-actor-identity.ts';
import { resolveGlobalNativeSkillDir } from './in-place-skills.ts';
import { createSkillImportService } from './services/skill-import.ts';

export function createGlobalSkillImporter(home: string) {
  const brainOnly = (): never => {
    throw new Error('Global import reached a project-only operation');
  };
  const service = createSkillImportService({
    contentDir: home,
    skillsHome: home,
    resolveSkillDirForRead: (_scope, name) => {
      const native = resolveGlobalNativeSkillDir(home, name);
      if (native) return native;
      const legacy = join(home, OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME, name);
      return existsSync(join(legacy, 'SKILL.md')) ? legacy : null;
    },
    parseFrontmatterDoc: (raw) => ({
      frontmatter: parseFrontmatterRecord(raw) ?? {},
      body: stripFrontmatter(raw).body,
    }),
    attributeOkArtifactWrite: brainOnly,
    commitOkArtifactWrite: brainOnly,
    shadowHeadSha: brainOnly,
    artifactWriterId: brainOnly,
    signalFiles() {},
  });
  return (input: {
    readonly acquiredDir: string;
    readonly sourceLabel: string;
    readonly ref?: string;
    readonly publisher?: string;
    readonly upstreamSkill?: string;
  }) =>
    service.runSkillImport({
      ...input,
      scope: 'global',
      actor: extractActorIdentity({}, undefined),
    });
}
