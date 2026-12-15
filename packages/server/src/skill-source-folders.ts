import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { renamedSkillName } from '@inkeep/openknowledge-core';
import {
  type FetchedListing,
  parseSkillDir,
  readSkillDirMeta,
  type SourceSpec,
} from '@inkeep/openknowledge-core/skills-catalog';
import { reimportCandidates } from './services/skill-reimport.ts';
import type { RecordedFolderUpdate } from './skill-reimport-plan.ts';
import type { SourceSkillWanted } from './skills-served/local-skill-sources.ts';

type SkillDir = { name: string; dir: string };

export function publisherFromSource(source: string): string | undefined {
  return /github\.com[/:]([\w.-]+)\//.exec(source)?.[1];
}

export function chosenSkillDir<T extends SkillDir>(
  dirs: readonly T[],
  requested: string,
): T | undefined {
  return (
    dirs.find((d) => d.name === requested) ??
    dirs.find((d) => readSkillDirMeta(d.dir)?.name === requested) ??
    dirs.find((d) => d.name === renamedSkillName(requested))
  );
}

export function recordsSkillFolder(spec: SourceSpec): boolean {
  return spec.kind === 'git' && !spec.subpath;
}

export function skillFolderWithin(root: string, dir: string): string {
  return relative(root, dir).split(sep).join('/');
}

function usableRecordedSubpath(subpath: string | undefined): string | undefined {
  if (subpath === undefined || /^[A-Za-z]:/.test(subpath)) return undefined;
  const segments = subpath.split('/');
  return segments.every((s) => s !== '' && s !== '.' && s !== '..' && !/[\\\0\r\n]/.test(s))
    ? subpath
    : undefined;
}

export async function fetchPickedFolders(
  listing: FetchedListing,
  pickedDirs: readonly string[],
): Promise<{ dirs: string[]; ref: string | undefined; cleanup: () => void }> {
  if (!listing.fetchFolders || pickedDirs.length === 0) {
    return { dirs: [...pickedDirs], ref: listing.ref, cleanup: () => {} };
  }
  const folders = pickedDirs.map((dir) => skillFolderWithin(listing.dir, dir));
  const content = await listing.fetchFolders([...new Set(folders)]);
  return {
    dirs: folders.map((folder) => join(content.dir, folder)),
    ref: content.ref,
    cleanup: content.cleanup,
  };
}

function pickOptions(wanted: SourceSkillWanted) {
  return {
    ...(wanted.recordedSkill !== undefined ? { recordedSkill: wanted.recordedSkill } : {}),
    localName: wanted.name,
    frontmatterNameOf: (dir: string) => parseSkillDir(dir)?.name,
  };
}

export function chooseReimportDirs(
  root: string,
  dirs: readonly SkillDir[],
  wanted: readonly SourceSkillWanted[],
  recordsFolders: boolean,
): { readonly name: string; readonly dir: string; readonly folder?: RecordedFolderUpdate }[] {
  const chosen: { name: string; dir: string; folder?: RecordedFolderUpdate }[] = [];
  for (const want of wanted) {
    const recordedFolder = recordsFolders ? usableRecordedSubpath(want.recordedFolder) : undefined;
    if (recordedFolder !== undefined && existsSync(join(root, recordedFolder, 'SKILL.md'))) {
      chosen.push({ name: want.name, dir: join(root, recordedFolder) });
      continue;
    }
    const candidates = reimportCandidates(dirs, pickOptions(want));
    const [pick] = candidates;
    if (pick === undefined) continue;
    const folder = skillFolderWithin(root, pick.dir);
    const found: RecordedFolderUpdate | undefined = !recordsFolders
      ? undefined
      : candidates.length === 1 && folder !== ''
        ? { kind: 'set', subpath: folder }
        : want.recordedFolder !== undefined
          ? { kind: 'clear' }
          : undefined;
    chosen.push({ name: want.name, dir: pick.dir, ...(found ? { folder: found } : {}) });
  }
  return chosen;
}
