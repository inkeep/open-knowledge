import { readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  pathspecArgs,
  type SkillOrigin,
  type SkillPluginIdentity,
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { resolveBrainIdentity } from '@inkeep/openknowledge-core/shadow-repo-layout';
import {
  inspectPluginSource,
  type PluginUpstream,
  parseSkillDir,
  pluginRepositoryUrl,
  readRepoMarketplacePlugins,
  repoMarketplacePluginFor,
  retrofitPackLockEntry,
  SKILLS_LOCK_REL,
  type SkillLockEntry,
} from '@inkeep/openknowledge-core/skills-catalog';
import type { BrainActionAuthority } from './brain-action-authority.ts';
import { readBrainGit } from './brain-git.ts';
import type { PinoLogger } from './logger.ts';
import { openPluginBaselines } from './plugin-skill-baseline.ts';
import { createSkillLocations, type SkillScope } from './skill-locations.ts';
import { type RecordedFolderUpdate, withRecordedFolder } from './skill-reimport-plan.ts';
import type { SkillsCatalogCache } from './skills-catalog-cache.ts';
import { mutateSkillsLock, readSkillsLockFile } from './skills-lock-store.ts';
import type { SkillImportRecordStore, SkillImportRecords } from './storage/providers.ts';

export function ownLockEntry(
  skills: Readonly<Record<string, SkillLockEntry>>,
  name: string,
): SkillLockEntry | undefined {
  return Object.hasOwn(skills, name) ? skills[name] : undefined;
}

function pluginSkillIdentity(
  upstream:
    | Pick<PluginUpstream, 'plugin' | 'marketplace' | 'provider' | 'repositoryUrl' | 'home'>
    | undefined,
  skillAbsDir: string,
): SkillPluginIdentity | null {
  if (!upstream) return null;
  try {
    if (realpathSync(skillAbsDir) !== realpathSync(upstream.home)) return null;
  } catch {
    return null;
  }
  return {
    name: upstream.plugin,
    marketplace: upstream.marketplace,
    provider: upstream.provider,
    url: upstream.repositoryUrl || null,
  };
}

export interface SkillImportRecord {
  readonly name: string;
  readonly source: string;
  readonly contentHash: string;
  readonly files: readonly string[];
  readonly localHash?: string;
  readonly ref?: string;
  readonly publisher?: string;
  readonly skill?: string;
  readonly subpath?: string;
  readonly baselineRef?: string;
  readonly importedBy?: string;
}

export interface SkillReimportRecord {
  readonly contentHash: string;
  readonly files: readonly string[];
  readonly localHash?: string;
  readonly ref?: string;
  readonly folder?: RecordedFolderUpdate;
  readonly baselineRef?: string;
}

export interface SkillListProvenance {
  readonly origin?: SkillOrigin;
  readonly modified?: true;
  readonly revertable?: true;
  readonly plugin?: SkillPluginIdentity;
}

export interface SkillProvenanceListRow {
  readonly scope: SkillScope;
  readonly name: string;
  readonly absDir: string;
  readonly contentHash: () => Promise<string | undefined>;
}

export interface SkillProvenanceListPass {
  fields(row: SkillProvenanceListRow): Promise<SkillListProvenance>;
  flush(): void;
}

export interface SkillProvenance {
  readonly contentDir: string;
  readonly log: PinoLogger;
  importedByHash(scope: SkillScope, contentHash: string): Promise<string | undefined>;
  recordImport(
    scope: SkillScope,
    record: SkillImportRecord,
    authority?: BrainActionAuthority,
  ): Promise<void>;
  rekey(
    scope: SkillScope,
    fromName: string,
    toName: string,
    localHash: string | undefined,
    authority?: BrainActionAuthority,
  ): Promise<void>;
  listPass(): SkillProvenanceListPass;
  reimportEntry(scope: SkillScope, name: string, absDir: string): Promise<SkillLockEntry | null>;
  recordReimport(
    scope: SkillScope,
    name: string,
    entry: SkillLockEntry,
    record: SkillReimportRecord,
    authority?: BrainActionAuthority,
  ): Promise<void>;
  gitTracked(absDir: string): Promise<boolean | undefined>;
}

export interface SkillProvenanceOptions {
  readonly projectDir: string | undefined;
  readonly contentDir: string;
  readonly skillsHome: string;
  readonly pluginSkillsByName: SkillsCatalogCache['pluginSkillsByName'];
  readonly log: PinoLogger;
  readonly projectRecords?: SkillImportRecordStore;
  readonly revertableSkills?: (
    lock: readonly { readonly name: string; readonly baselineRef?: string }[],
  ) => Promise<ReadonlySet<string>>;
}

export function bundleSelfIdentifiesAsPack(dir: string): boolean {
  try {
    const md = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
    const { frontmatter } = stripFrontmatter(md);
    return (
      frontmatter !== '' &&
      /^[ \t]+pack:[ \t]*"?[a-z0-9-]+"?[ \t]*$/m.test(unwrapFrontmatterFences(frontmatter))
    );
  } catch {
    return false;
  }
}

export function skillsLockPath(base: string, scope: SkillScope = 'project'): string {
  return join(scope === 'project' ? brainStateRoot(base) : base, ...SKILLS_LOCK_REL);
}

function skillOriginFor(entry: SkillLockEntry): SkillOrigin {
  const marketplaceUrl = pluginRepositoryUrl(entry.source, entry.pluginProvider);
  return {
    source: entry.source,
    publisher: entry.publisher ?? null,
    skill: entry.skill ?? null,
    ...(marketplaceUrl ? { marketplaceUrl } : {}),
    importedAt: entry.importedAt,
    autoUpdate: entry.autoUpdate ?? null,
  };
}

export function skillsLockRecords(lockPath: string): SkillImportRecordStore {
  return {
    read: async () => readSkillsLockFile(lockPath).skills,
    change: (update) =>
      mutateSkillsLock(lockPath, (lock) => ({ ...lock, skills: { ...update(lock.skills) } })),
  };
}

export async function carryOverSkillsLock(
  brainDir: string,
  records: SkillImportRecordStore,
): Promise<number> {
  const carried = readSkillsLockFile(skillsLockPath(brainDir)).skills;
  let count = 0;
  if (Object.keys(carried).length === 0) return count;
  await records.change((current) => {
    if (Object.keys(current).length > 0) return current;
    count = Object.keys(carried).length;
    return carried;
  });
  return count;
}

function withoutRecord(records: SkillImportRecords, name: string): SkillImportRecords {
  const { [name]: _removed, ...rest } = records;
  return rest;
}

export async function transferSkillLockEntry(
  from: SkillImportRecordStore,
  to: SkillImportRecordStore,
  toScope: SkillScope,
  name: string,
  toName: string = name,
): Promise<boolean> {
  const entry = ownLockEntry(await from.read(), name);
  if (!entry) return false;
  const movedEntry = { ...entry };
  if (toScope === 'global') delete movedEntry.baselineRef;
  await to.change((records) => ({ ...records, [toName]: movedEntry }));
  await from.change((records) => withoutRecord(records, name));
  return true;
}

export function updateSkillLockEntry(
  records: SkillImportRecordStore,
  name: string,
  patch: Partial<SkillLockEntry>,
): Promise<void> {
  return records.change((current) => {
    const entry = ownLockEntry(current, name);
    if (!entry) return current;
    return { ...current, [name]: { ...entry, ...patch } };
  });
}

function importLockEntry(record: SkillImportRecord, importedAt: string): SkillLockEntry {
  const plugin = inspectPluginSource(record.source);
  return {
    source: record.source,
    ...(plugin ? { pluginProvider: plugin.provider } : {}),
    ...(record.ref === undefined ? {} : { ref: record.ref }),
    contentHash: record.contentHash,
    files: [...record.files],
    ...(record.localHash === undefined ? {} : { localHash: record.localHash }),
    ...(record.publisher === undefined ? {} : { publisher: record.publisher }),
    importedAt,
    ...(record.importedBy === undefined ? {} : { importedBy: record.importedBy }),
    ...(record.skill === undefined ? {} : { skill: record.skill }),
    ...(record.subpath === undefined ? {} : { subpath: record.subpath }),
    ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
  };
}

export function createSkillProvenance(options: SkillProvenanceOptions): SkillProvenance {
  const {
    projectDir: brainDir,
    contentDir,
    skillsHome,
    pluginSkillsByName,
    log,
    projectRecords: brainRecords,
    revertableSkills,
  } = options;
  const locations = createSkillLocations({
    contentDir,
    projectDir: brainDir,
    skillsHome,
    pluginSkillsByName,
    log,
  });
  const lockPathOf = (scope: SkillScope): string | undefined => {
    const base = scope === 'project' ? brainDir : skillsHome;
    return base === undefined ? undefined : skillsLockPath(base, scope);
  };
  const recordsOf = (
    scope: SkillScope,
  ): { readonly where: string; readonly records: SkillImportRecordStore } | undefined => {
    if (scope === 'project' && brainRecords !== undefined)
      return { where: 'project store', records: brainRecords };
    const lockPath = lockPathOf(scope);
    return lockPath === undefined
      ? undefined
      : { where: lockPath, records: skillsLockRecords(lockPath) };
  };
  const brainIdentity = () => resolveBrainIdentity(brainDir ?? contentDir);
  const pluginSelfIdentity = (name: string, identity: string, absDir: string) =>
    pluginSkillIdentity(pluginSkillsByName(identity).get(name), absDir);
  const lockWrite = async (
    operation: 'import' | 'rename' | 'reimport',
    scope: SkillScope,
    name: string,
    lockPath: string,
    write: () => Promise<void>,
  ) => {
    try {
      await write();
    } catch (err) {
      log.warn(
        { event: 'skill-provenance.lock-write-failed', operation, scope, name, lockPath, err },
        'could not record a skill in its lock file',
      );
      throw err;
    }
  };
  return {
    contentDir,
    log,
    async importedByHash(scope, contentHash) {
      const target = recordsOf(scope);
      if (target === undefined) return undefined;
      try {
        return Object.entries(await target.records.read()).find(
          ([, entry]) => entry.contentHash === contentHash,
        )?.[0];
      } catch (err) {
        log.warn(
          {
            event: 'skill-provenance.lock-read-failed',
            operation: 'import',
            scope,
            lockPath: target.where,
            err,
          },
          'could not read the skills lock; the import goes ahead without looking for an earlier copy',
        );
        return undefined;
      }
    },
    async recordImport(scope, record, authority) {
      const target = recordsOf(scope);
      if (target === undefined) return;
      const entry = importLockEntry(record, new Date().toISOString());
      await lockWrite('import', scope, record.name, target.where, () =>
        target.records.change((records) => ({ ...records, [record.name]: entry }), authority),
      );
    },
    async rekey(scope, fromName, toName, localHash, authority) {
      const target = recordsOf(scope);
      if (target === undefined) return;
      await lockWrite('rename', scope, toName, target.where, () =>
        target.records.change((records) => {
          const entry = ownLockEntry(records, fromName);
          if (!entry) return records;
          return { ...withoutRecord(records, fromName), [toName]: { ...entry, localHash } };
        }, authority),
      );
    },
    listPass() {
      const identity = brainIdentity();
      const locks = new Map<SkillScope, Promise<SkillImportRecords | undefined>>();
      const lockOf = (scope: SkillScope) => {
        const known = locks.get(scope);
        if (known !== undefined) return known;
        const target = recordsOf(scope);
        const read =
          target === undefined
            ? Promise.resolve(undefined)
            : target.records.read().catch((err: unknown) => {
                log.warn(
                  {
                    event: 'skill-provenance.lock-read-failed',
                    operation: 'list',
                    scope,
                    lockPath: target.where,
                    err,
                  },
                  'could not read the skills lock; its skills list without import provenance',
                );
                return undefined;
              });
        locks.set(scope, read);
        return read;
      };
      let resolvable: Promise<ReadonlySet<string>> | undefined;
      const resolvableOf = (lock: SkillImportRecords) => {
        resolvable ??= (async () => {
          const entries = Object.entries(lock).map(([name, entry]) =>
            entry.baselineRef === undefined ? { name } : { name, baselineRef: entry.baselineRef },
          );
          if (
            revertableSkills === undefined ||
            !entries.some((entry) => entry.baselineRef !== undefined)
          )
            return new Set<string>();
          try {
            return await revertableSkills(entries);
          } catch (err) {
            log.warn(
              { event: 'skill-provenance.baseline-lookup-failed', err },
              'could not look up skill install baselines; skills list as not revertable',
            );
            return new Set<string>();
          }
        })();
        return resolvable;
      };
      const baselines = openPluginBaselines(contentDir);
      let repoPlugins: ReturnType<typeof readRepoMarketplacePlugins> | undefined;
      const repoPluginIdentity = (absDir: string): SkillPluginIdentity | null => {
        repoPlugins ??= readRepoMarketplacePlugins(contentDir);
        const plugin = repoMarketplacePluginFor(repoPlugins, absDir);
        return plugin
          ? {
              name: plugin.name,
              marketplace: plugin.marketplace,
              provider: 'claude',
              url: plugin.url || null,
            }
          : null;
      };
      const fieldsOf = async ({
        scope,
        name,
        absDir,
        contentHash,
      }: SkillProvenanceListRow): Promise<SkillListProvenance> => {
        const plugin =
          pluginSelfIdentity(name, identity, absDir) ??
          (scope === 'project' ? repoPluginIdentity(absDir) : null);
        if (plugin !== null) return { plugin };
        const base = scope === 'project' ? contentDir : skillsHome;
        const lock = await lockOf(scope);
        const own = lock === undefined ? undefined : ownLockEntry(lock, name);
        const entry =
          own ??
          locations.synthBuiltinLockEntry(base, name, scope) ??
          locations.synthPluginLockEntry(name, identity, absDir);
        if (!entry) return {};
        const revertable =
          scope === 'project' &&
          lock !== undefined &&
          own?.baselineRef !== undefined &&
          (await resolvableOf(lock)).has(name);
        const currentHash = async () => {
          try {
            return await contentHash();
          } catch (err) {
            log.warn(
              { event: 'skill-provenance.content-hash-failed', scope, path: absDir, err },
              'could not hash a listed skill; it lists without Modified',
            );
            return undefined;
          }
        };
        const modified = await (async () => {
          if (entry.localHash !== undefined) {
            const hash = await currentHash();
            return hash !== undefined && hash !== entry.localHash;
          }
          const upstream = pluginSkillsByName(identity).get(name)?.contentHash;
          if (upstream === undefined) return false;
          const hash = await currentHash();
          return hash !== undefined && baselines.isModified(scope, name, hash, upstream);
        })();
        return {
          origin: skillOriginFor(entry),
          ...(modified ? { modified: true } : {}),
          ...(revertable ? { revertable: true } : {}),
        };
      };
      return {
        async fields(row) {
          try {
            return await fieldsOf(row);
          } catch (err) {
            log.warn(
              {
                event: 'skill-provenance.list-fields-failed',
                scope: row.scope,
                path: row.absDir,
                err,
              },
              'could not compute provenance for a listed skill; it lists without it',
            );
            return {};
          }
        },
        flush: () => {
          try {
            baselines.flush();
          } catch (err) {
            log.warn(
              { event: 'skill-provenance.baseline-flush-failed', err },
              'could not save plugin skill baselines',
            );
          }
        },
      };
    },
    async reimportEntry(scope, name, absDir) {
      const target = recordsOf(scope);
      if (target !== undefined) {
        let records: SkillImportRecords;
        try {
          records = await target.records.read();
        } catch (err) {
          log.warn(
            {
              event: 'skill-provenance.lock-read-failed',
              operation: 'reimport',
              scope,
              lockPath: target.where,
              err,
            },
            'could not read the skills lock to update a skill from its source',
          );
          throw err;
        }
        const recorded = ownLockEntry(records, name);
        if (recorded) return recorded;
      }
      return (
        retrofitPackLockEntry(
          name,
          parseSkillDir(absDir)?.contentHash ?? '',
          new Date().toISOString(),
          { selfIdentifiesAsPack: bundleSelfIdentifiesAsPack(absDir) },
        ) ??
        locations.synthBuiltinLockEntry(
          scope === 'project' ? contentDir : skillsHome,
          name,
          scope,
        ) ??
        locations.synthPluginLockEntry(name, brainIdentity(), absDir)
      );
    },
    async recordReimport(scope, name, entry, record, authority) {
      const target = recordsOf(scope);
      if (target === undefined) return;
      await lockWrite('reimport', scope, name, target.where, () =>
        target.records.change((records) => {
          const {
            ref: _ref,
            localHash: _localHash,
            ...kept
          } = withRecordedFolder(ownLockEntry(records, name) ?? entry, record.folder);
          return {
            ...records,
            [name]: {
              ...kept,
              contentHash: record.contentHash,
              files: [...record.files],
              ...(record.localHash === undefined ? {} : { localHash: record.localHash }),
              ...(record.ref === undefined ? {} : { ref: record.ref }),
              ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
              importedAt: new Date().toISOString(),
            },
          };
        }, authority),
      );
    },
    async gitTracked(absDir) {
      if (brainDir === undefined) return undefined;
      try {
        const rel = relative(brainDir, absDir).split(sep).join('/');
        const listed = await readBrainGit(brainDir, ['ls-files', ...pathspecArgs([rel])], 15_000);
        return listed.trim().length > 0;
      } catch (err) {
        log.warn(
          { event: 'skill-provenance.git-tracked-failed', path: absDir, err },
          'could not ask git whether a skill is tracked; the update preview leaves it out',
        );
        return undefined;
      }
    },
  };
}
