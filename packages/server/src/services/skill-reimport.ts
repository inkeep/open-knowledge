import { renamedSkillName } from '@inkeep/openknowledge-core';

interface ReimportPickOptions {
  recordedSkill?: string;
  localName: string;
  frontmatterNameOf: (dir: string) => string | undefined;
}

export function reimportCandidates<T extends { name: string; dir: string }>(
  dirs: readonly T[],
  opts: ReimportPickOptions,
): T[] {
  const { recordedSkill, localName, frontmatterNameOf } = opts;
  const renamed = renamedSkillName(recordedSkill ?? localName);
  const rules: Array<(d: T) => boolean> = [
    (d) => recordedSkill !== undefined && recordedSkill !== '' && d.name === recordedSkill,
    (d) => d.name === localName,
    (d) => frontmatterNameOf(d.dir) === localName,
    (d) => renamed !== undefined && d.name === renamed,
  ];
  for (const rule of rules) {
    const matches = dirs.filter(rule);
    if (matches.length > 0) return matches;
  }
  return dirs.length === 1 ? [...dirs] : [];
}
