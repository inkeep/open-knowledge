import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  LEGACY_SKILL_STORE_ROOT,
  OPENKNOWLEDGE_DIR,
  OPENKNOWLEDGE_PLUGINS_REPO,
  SKILL_NAME_REGEX,
  SKILLS_STORE_DIRNAME,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { parseSkillDir, type SkillsLock } from '@inkeep/openknowledge-core/skills-catalog';
import {
  resolveGlobalNativeSkillDir,
  scanGlobalInPlaceSkills,
  scanInPlaceSkills,
} from './in-place-skills.ts';
import type { PinoLogger } from './logger.ts';
import { isInternalBundleSkillName } from './skill-bundles.ts';
import { INVALID_SKILL_NAME_TITLE, skillRefusal } from './skill-operation-refusal.ts';
import { skillProjectionEditorIds, skillProjectionRoots } from './skill-projection.ts';
import type { SkillsCatalogCache } from './skills-catalog-cache.ts';

export type SkillScope = 'project' | 'global';

interface SkillLocationsOptions {
  readonly contentDir: string;
  readonly projectDir: string | undefined;
  readonly skillsHome: string;
  readonly pluginSkillsByName: SkillsCatalogCache['pluginSkillsByName'];
  readonly log: PinoLogger;
}

export function isValidSkillName(name: string): boolean {
  return Boolean(name) && name.length <= 64 && SKILL_NAME_REGEX.test(name);
}

export function requireSkillName(name: string): void {
  if (!isValidSkillName(name))
    throw skillRefusal(400, 'urn:openknowledge:error:invalid-request', INVALID_SKILL_NAME_TITLE);
}

export function createSkillLocations(options: SkillLocationsOptions) {
  const { contentDir, projectDir: brainDir, skillsHome, pluginSkillsByName, log } = options;

  function resolveSkillsRoot(scope: SkillScope): string {
    return scope === 'global'
      ? resolve(skillsHome, OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME)
      : resolve(brainStateRoot(contentDir), OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME);
  }

  function resolveSkillDirForRead(scope: SkillScope, name: string, host?: string): string | null {
    const store = resolve(resolveSkillsRoot(scope), name);
    if (scope === 'global') {
      if (host !== undefined) {
        const row = scanGlobalInPlaceSkills(skillsHome).find(
          (s) => s.name === name && s.hosts.includes(host),
        );
        return row ? resolve(skillsHome, row.dir) : null;
      }
      const native = resolveGlobalNativeSkillDir(skillsHome, name);
      if (native !== null) return native;
      return existsSync(join(store, 'SKILL.md')) ? store : null;
    }
    const inPlace = scanInPlaceSkills(contentDir).find(
      (s) => s.name === name && (host === undefined || s.hosts.includes(host)),
    );
    if (inPlace) return resolve(contentDir, inPlace.dir);
    if (host !== undefined) return null;
    return existsSync(join(store, 'SKILL.md')) ? store : null;
  }

  function brainSkillDirRel(name: string): string {
    const dir = resolveSkillDirForRead('project', name);
    return dir ? skillRelPath(dir, 'project') : `${LEGACY_SKILL_STORE_ROOT}/${name}`;
  }

  function resolveBuiltinSkillDir(
    base: string,
    name: string,
    scope: SkillScope,
    host?: string,
  ): { dir: string; skillMd: string; hosts: string[]; relPath: string } | null {
    const hosts: string[] = [];
    let chosenDir: string | null = null;
    const scopeRoots = skillProjectionRoots(scope);
    const roots: Array<{ id: string; root: string }> = [
      ...skillProjectionEditorIds(scope).map((editorId) => ({
        id: editorId as string,
        root: scopeRoots[editorId] ?? '',
      })),
      { id: 'agents', root: AGENTS_SKILLS_ROOT },
    ];
    for (const { id, root } of roots) {
      if (!root) continue;
      const dir = resolve(base, ...root.split('/'), name);
      if (!existsSync(resolve(dir, 'SKILL.md'))) continue;
      hosts.push(id);
      if (host !== undefined ? id === host : chosenDir === null) chosenDir = dir;
    }
    if (chosenDir === null) return null;
    const skillMd = resolve(chosenDir, 'SKILL.md');
    return {
      dir: chosenDir,
      skillMd,
      hosts,
      relPath: relative(base, skillMd).split(/[\\/]/).filter(Boolean).join('/'),
    };
  }

  function synthBuiltinLockEntry(
    base: string,
    name: string,
    scope: SkillScope,
  ): SkillsLock['skills'][string] | null {
    if (!isInternalBundleSkillName(name)) return null;
    const resolved = resolveBuiltinSkillDir(base, name, scope);
    if (!resolved) return null;
    const contentHash = parseSkillDir(resolved.dir)?.contentHash ?? '';
    let importedAt: string;
    try {
      importedAt = statSync(resolved.skillMd).mtime.toISOString();
    } catch {
      importedAt = new Date(0).toISOString();
    }
    return {
      source: OPENKNOWLEDGE_PLUGINS_REPO,
      skill: name,
      contentHash,
      autoUpdate: false,
      importedAt,
    };
  }

  function synthPluginLockEntry(
    name: string,
    identity: string,
    skillAbsDir?: string,
  ): SkillsLock['skills'][string] | null {
    const upstream = pluginSkillsByName(identity).get(name);
    if (!upstream) return null;
    if (skillAbsDir !== undefined) {
      try {
        if (realpathSync(skillAbsDir) === realpathSync(upstream.home)) return null;
      } catch {}
    }
    let importedAt: string;
    try {
      importedAt = statSync(join(upstream.home, 'SKILL.md')).mtime.toISOString();
    } catch (err) {
      log.warn({ err, home: upstream.home }, 'plugin bundle unreadable; origin dated epoch');
      importedAt = new Date(0).toISOString();
    }
    return {
      source: upstream.home,
      skill: name,
      contentHash: upstream.contentHash,
      autoUpdate: false,
      importedAt,
    };
  }

  function skillRelPath(abs: string, scope: SkillScope): string {
    if (scope === 'project') {
      const store = resolveSkillsRoot('project');
      if (abs.startsWith(store + sep)) {
        return `${LEGACY_SKILL_STORE_ROOT}/${relative(store, abs).split(sep).join('/')}`;
      }
    }
    const base = scope === 'global' ? skillsHome : contentDir;
    return relative(base, abs).split(/[\\/]/).filter(Boolean).join('/');
  }

  function skillInstallBase(scope: SkillScope): string | undefined {
    return scope === 'global' ? skillsHome : brainDir;
  }

  function effectiveSkillRoot(
    scope: SkillScope,
    name: string,
    host?: string,
  ): { root: string; dirRel: string; realDir: string | null } {
    const realDir = resolveSkillDirForRead(scope, name, host);
    const root = realDir !== null ? dirname(realDir) : resolveSkillsRoot(scope);
    const dirRel =
      realDir !== null ? skillRelPath(realDir, scope) : `${OPENKNOWLEDGE_DIR}/skills/${name}`;
    return { root, dirRel, realDir };
  }

  function localSkillHash(skillsRoot: string, name: string): string | undefined {
    return parseSkillDir(resolve(skillsRoot, name))?.contentHash;
  }

  return {
    resolveSkillsRoot,
    resolveSkillDirForRead,
    projectSkillDirRel: brainSkillDirRel,
    resolveBuiltinSkillDir,
    synthBuiltinLockEntry,
    synthPluginLockEntry,
    skillRelPath,
    skillInstallBase,
    effectiveSkillRoot,
    localSkillHash,
  };
}
