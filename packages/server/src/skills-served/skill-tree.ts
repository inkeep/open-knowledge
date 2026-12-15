import { Buffer } from 'node:buffer';
import { SkillCompanionBytesSchema } from '@inkeep/openknowledge-core';
import type { SkillCatalog } from './catalog.ts';
import { inStudioOrder, readStudioSkill, readStudioSkillFile } from './studio-reads.ts';

export interface SkillVersionFile {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export async function readBrainSkillTree(
  catalog: SkillCatalog,
  name: string,
): Promise<{ readonly folder: string; readonly files: readonly SkillVersionFile[] } | undefined> {
  const [skill] = inStudioOrder(await catalog.listServedSkills({ name }));
  if (skill === undefined) return undefined;
  const query = { name, scope: 'project' } as const;
  const listed = await readStudioSkill(catalog, query);
  const manifest = await readStudioSkillFile(catalog, { ...query, path: 'SKILL.md' });
  const encoder = new TextEncoder();
  const files: SkillVersionFile[] = [{ path: 'SKILL.md', bytes: encoder.encode(manifest.text) }];
  for (const file of listed.skill.files ?? []) {
    if (file.text !== null) {
      files.push({ path: file.path, bytes: encoder.encode(file.text) });
      continue;
    }
    const read = await readStudioSkillFile(catalog, { ...query, path: file.path, bytes: '1' });
    const companion = SkillCompanionBytesSchema.parse({
      path: file.path,
      base64: 'base64' in read ? read.base64 : undefined,
      sha256: 'sha256' in read ? read.sha256 : undefined,
    });
    files.push({ path: file.path, bytes: new Uint8Array(Buffer.from(companion.base64, 'base64')) });
  }
  return { folder: skill.path, files };
}
