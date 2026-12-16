import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  isReservedConfigSegment,
  LEGACY_SKILL_STORE_ROOT,
  RESERVED_CONFIG_SEGMENTS,
} from '@inkeep/openknowledge-core';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { canonicalContentPathIsRefused } from './fs-safety.ts';
import { tracedCpSync, tracedMkdirSync, tracedRmSync } from './fs-traced.ts';
import { type InPlaceSkill, scanInPlaceSkills } from './in-place-skills.ts';
import { getLogger } from './logger.ts';
import { makeManagedSkillCopyWritable } from './managed-skill-copy.ts';
import type { SkillScope } from './skill-locations.ts';
import {
  mutateSkillPlacementsStore,
  readSkillPlacementsStore,
  resolveSkillPlacementPath,
  type SkillPlacement,
} from './skill-placements-store.ts';

export type { SkillPlacement } from './skill-placements-store.ts';

const log = getLogger('skill-placements');

const RESERVED_SHORT_NAME_PREFIXES = RESERVED_CONFIG_SEGMENTS.map((name) =>
  name.slice(1, 7).toLowerCase(),
);

function withoutTrailingDotsAndSpaces(segment: string): string {
  let end = segment.length;
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end--;
  return segment.slice(0, end);
}

function isReservedShortName(segment: string): boolean {
  const lower = segment.toLowerCase();
  return RESERVED_SHORT_NAME_PREFIXES.some((prefix) =>
    ['1', '2', '3', '4'].some((n) => lower === `${prefix}~${n}`),
  );
}

export function isRefusedOpenKnowledgePlacementRoot(rootRel: string): boolean {
  const slashed = rootRel.replace(/\\/g, '/');
  if (/^([A-Za-z]:|[/~])/.test(slashed)) return true;
  const normalized = posix.normalize(slashed);
  if (normalized === '..' || normalized.startsWith('../')) return true;
  const firstSegment = withoutTrailingDotsAndSpaces(
    (normalized.split('/')[0] ?? '').split(':')[0] ?? '',
  );
  const underConfigDir = isReservedConfigSegment(firstSegment) || isReservedShortName(firstSegment);
  return underConfigDir && normalized !== LEGACY_SKILL_STORE_ROOT;
}

export function readSkillPlacements(brainDir: string): Record<string, SkillPlacement[]> {
  const out: Record<string, SkillPlacement[]> = {};
  const stored = Object.entries(readSkillPlacementsStore(brainDir).skills);
  if (stored.length === 0) return out;
  const realBase = realpathSync(brainDir);
  for (const [name, list] of stored) {
    const live = list.filter((placement) => {
      const abs = resolveSkillPlacementPath(brainDir, placement.path);
      return (
        abs !== null &&
        existsSync(join(abs, 'SKILL.md')) &&
        realpathSync(abs) === join(realBase, placement.path)
      );
    });
    if (live.length > 0) out[name] = live;
  }
  return out;
}

export async function removeSkillPlacement(
  brainDir: string,
  name: string,
  path: string,
): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    const kept = (file.skills[name] ?? []).filter((p) => p.path !== path);
    file.skills = { ...file.skills };
    if (kept.length > 0) file.skills[name] = kept;
    else delete file.skills[name];
  });
}

export async function forgetSkillCopyPlacements(
  brainDir: string,
  name: string,
  paths?: readonly string[],
): Promise<void> {
  const forgotten = paths === undefined ? undefined : new Set(paths);
  await mutateSkillPlacementsStore(brainDir, (file) => {
    const list = file.skills[name] ?? [];
    const kept = list.filter(
      (placement) =>
        placement.mode !== 'copy' || (forgotten !== undefined && !forgotten.has(placement.path)),
    );
    if (kept.length === list.length) return;
    file.skills = { ...file.skills };
    if (kept.length > 0) file.skills[name] = kept;
    else delete file.skills[name];
  });
}

export function recordedSkillCopies(
  brainDir: string,
  contentDir: string,
): { readonly skillName: string; readonly copyPath: string }[] {
  return Object.entries(readSkillPlacementsStore(brainDir).skills).flatMap(([skillName, list]) =>
    list.flatMap((placement) => {
      if (placement.mode !== 'copy') return [];
      const copyPath = relative(contentDir, resolve(brainDir, placement.path)).split(sep).join('/');
      return copyPath === '' ||
        copyPath === '..' ||
        copyPath.startsWith('../') ||
        isAbsolute(copyPath)
        ? []
        : [{ skillName, copyPath }];
    }),
  );
}

export async function forgetAllSkillCopyPlacements(brainDir: string): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    if (!Object.values(file.skills).some((list) => list.some((p) => p.mode === 'copy'))) return;
    file.skills = Object.fromEntries(
      Object.entries(file.skills).flatMap(([name, list]) => {
        const kept = list.filter((placement) => placement.mode !== 'copy');
        return kept.length > 0 ? [[name, kept] as const] : [];
      }),
    );
  });
}

export async function clearSkillPlacements(brainDir: string, name: string): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    if (file.skills[name] === undefined) return;
    file.skills = { ...file.skills };
    delete file.skills[name];
  });
}

export async function recordSkillPlacement(
  brainDir: string,
  name: string,
  placement: SkillPlacement,
): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    file.skills = { ...file.skills };
    const list = (file.skills[name] ?? []).filter((p) => p.path !== placement.path);
    list.push(placement);
    file.skills[name] = list;
  });
}

export function skillPlacementPath(brainDir: string, contentDir: string, dir: string): string {
  return relative(brainDir, resolve(contentDir, dir)).split(sep).join('/');
}

function replaceDirContents(source: string, target: string): void {
  const wanted = new Set(readdirSync(source));
  for (const entry of readdirSync(target))
    if (!wanted.has(entry)) tracedRmSync(join(target, entry), { recursive: true, force: true });
  for (const entry of wanted) {
    const from = join(source, entry);
    const to = join(target, entry);
    const existing = existsSync(to) ? lstatSync(to) : undefined;
    if (statSync(from).isDirectory()) {
      if (existing && !existing.isDirectory()) tracedRmSync(to, { force: true });
      if (!existing?.isDirectory()) tracedMkdirSync(to);
      replaceDirContents(from, to);
      continue;
    }
    if (existing?.isDirectory() || existing?.isSymbolicLink())
      tracedRmSync(to, { recursive: true, force: true });
    tracedCpSync(from, to, { dereference: true });
  }
}

function firstEntryLeavingFolder(path: string, contentDir: string): string | null {
  if (canonicalContentPathIsRefused(path, realpathSync(path), contentDir))
    return relative(contentDir, path);
  if (!statSync(path).isDirectory()) return null;
  for (const entry of readdirSync(path)) {
    const refused = firstEntryLeavingFolder(join(path, entry), contentDir);
    if (refused !== null) return refused;
  }
  return null;
}

export async function resyncRecordedSkillCopies(
  brainDir: string,
  contentDir: string,
  skillsOverride?: InPlaceSkill[],
  scope: SkillScope = 'project',
): Promise<{ refreshed: number; refused: number }> {
  const placements = readSkillPlacements(brainDir);
  const chosen = new Map<string, InPlaceSkill>();
  for (const skill of skillsOverride ?? scanInPlaceSkills(contentDir))
    if (!chosen.has(skill.name)) chosen.set(skill.name, skill);
  for (const skill of chosen.values()) {
    const recorded = new Set((placements[skill.name] ?? []).map((p) => p.path));
    for (const dir of skill.copyDirs) {
      const path = skillPlacementPath(brainDir, contentDir, dir);
      if (recorded.has(path)) continue;
      if (resolveSkillPlacementPath(brainDir, path) === null) continue;
      const placement: SkillPlacement = { path, mode: 'copy', hash: skill.contentHash };
      await recordSkillPlacement(brainDir, skill.name, placement);
      placements[skill.name] = [...(placements[skill.name] ?? []), placement];
    }
  }
  if (Object.keys(placements).length === 0) return { refreshed: 0, refused: 0 };
  let refreshed = 0;
  let refused = 0;
  for (const skill of chosen.values()) {
    const list = placements[skill.name];
    if (!list) continue;
    const canonicalAbs = resolveSkillPlacementPath(contentDir, skill.dir);
    if (canonicalAbs === null && scope === 'global') continue;
    for (const p of list) {
      if (p.mode !== 'copy' || p.hash === undefined) continue;
      let copyAbs = resolveSkillPlacementPath(brainDir, p.path);
      if (copyAbs === null) continue;
      if (copyAbs === canonicalAbs) continue;
      const current = parseSkillDir(copyAbs)?.contentHash;
      if (current === undefined) continue;
      if (current === skill.contentHash) {
        if (p.hash !== current) {
          await recordSkillPlacement(brainDir, skill.name, { ...p, hash: current });
        }
        continue;
      }
      if (current !== p.hash) continue;
      copyAbs = resolveSkillPlacementPath(brainDir, p.path);
      if (copyAbs === null) continue;
      const refusedEntry =
        canonicalAbs === null
          ? skill.dir
          : scope === 'project'
            ? firstEntryLeavingFolder(canonicalAbs, contentDir)
            : null;
      if (canonicalAbs === null || refusedEntry !== null) {
        log.warn(
          { skill: skill.name, path: p.path, entry: refusedEntry },
          'Recorded skill copy not refreshed: an entry in the skill resolves outside the brain folder or into its private state',
        );
        refused += 1;
        continue;
      }
      makeManagedSkillCopyWritable(copyAbs);
      replaceDirContents(canonicalAbs, copyAbs);
      await recordSkillPlacement(brainDir, skill.name, { ...p, hash: skill.contentHash });
      refreshed += 1;
    }
  }
  return { refreshed, refused };
}
