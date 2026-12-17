import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  CLOUD_SKILL_ROOTS,
  currentDesktopProduct,
  retiredBuiltinSkillNames,
  USER_SKILL_HOSTS,
} from '@inkeep/openknowledge-core';
import { type BundleId, USER_GLOBAL_BUNDLE_IDS } from '@inkeep/openknowledge-server/cli-support';
import { cloudSkillRootDir, cloudUserSkillRootBase } from './cloud-skill-roots.ts';
import { isRetiredBuiltinSkillName } from './retired-skill-copies.ts';

function assertUsableHome(home: string): string {
  if (!isAbsolute(home)) {
    throw new Error(
      `skill cleanup requires an absolute home directory; got ${JSON.stringify(home)}`,
    );
  }
  const normalized = resolve(home);
  if (normalized === sep || dirname(normalized) === normalized) {
    throw new Error(`skill cleanup refuses to operate on the filesystem root (${normalized})`);
  }
  return normalized;
}

export interface SkillBundleTarget {
  path: string;
  containWithin: string;
  bundleId: BundleId;
  scope: 'central' | 'host';
  hostDir?: string;
  requireOurSkill?: true;
}

export interface UserGlobalSkillBundleTargetOptions {
  readonly cloud?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function cloudOnlyUserRoots(): string[] {
  const stableRoots = new Set([AGENTS_SKILLS_ROOT, ...USER_SKILL_HOSTS.map((h) => h.skillsRoot)]);
  const cloudRoots: readonly (string | null)[] = Object.values(CLOUD_SKILL_ROOTS.user);
  return [...new Set(cloudRoots)].filter(
    (root): root is string => root !== null && !stableRoots.has(root),
  );
}

export function userGlobalSkillBundleTargets(
  homeInput: string,
  options: UserGlobalSkillBundleTargetOptions = {},
): SkillBundleTarget[] {
  const home = assertUsableHome(homeInput);
  const targets: SkillBundleTarget[] = [];
  const { discoverySkillDirName } = currentDesktopProduct();
  for (const bundleId of USER_GLOBAL_BUNDLE_IDS)
    for (const name of [
      discoverySkillDirName,
      ...retiredBuiltinSkillNames(discoverySkillDirName),
    ]) {
      const retired = isRetiredBuiltinSkillName(name);
      targets.push({
        path: join(home, '.agents', 'skills', name),
        containWithin: home,
        bundleId,
        scope: 'central',
        ...(retired ? { requireOurSkill: true as const } : {}),
      });
      for (const host of USER_SKILL_HOSTS) {
        const literal = join(home, host.skillsRoot, name);
        if (host.editorId !== 'pi') {
          targets.push({
            path: literal,
            containWithin: home,
            bundleId,
            scope: 'host',
            hostDir: host.hostDir,
            ...(retired ? { requireOurSkill: true as const } : {}),
          });
          continue;
        }
        const resolved = join(cloudSkillRootDir('user', home, host.skillsRoot, options.env), name);
        const pathBases = new Map([
          [literal, home],
          [resolved, cloudUserSkillRootBase(home, host.skillsRoot, options.env)],
        ]);
        for (const [path, containWithin] of pathBases) {
          targets.push({
            path,
            containWithin,
            bundleId,
            scope: 'host',
            hostDir: host.hostDir,
            requireOurSkill: true,
          });
        }
      }
      if (!options.cloud) continue;
      for (const root of cloudOnlyUserRoots()) {
        targets.push({
          path: join(cloudSkillRootDir('user', home, root, options.env), name),
          containWithin: cloudUserSkillRootBase(home, root, options.env),
          bundleId,
          scope: 'host',
          hostDir: root,
          requireOurSkill: true,
        });
      }
    }
  return targets;
}
