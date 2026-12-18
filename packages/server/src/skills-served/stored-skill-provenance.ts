import type { SkillLockEntry } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { skillBundleContentHash } from '@inkeep/openknowledge-core/skills-catalog/bundle-hash';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { withRecordedFolder } from '../skill-reimport-plan.ts';
import type {
  SkillBaselineHistory,
  SkillImportRecordStore,
  SkillImportRecords,
} from '../storage/providers.ts';
import type { SkillCatalog } from './catalog.ts';
import type {
  StoredSkillBundle,
  StudioSkillProvenanceHost,
  StudioSkillReads,
} from './studio-provenance.ts';

async function servedSkillBundle(
  catalog: SkillCatalog,
  folder: string,
  storedText?: (path: DocumentPath) => Promise<string | undefined>,
  companionPaths?: ReadonlySet<string>,
): Promise<StoredSkillBundle | undefined> {
  const bundle = await catalog.readServedSkill(folder);
  const skillMd = bundle?.files.find((file) => file.path === `${folder}/SKILL.md`);
  if (!bundle || !skillMd) return undefined;
  const text = async (file: { readonly path: DocumentPath; readonly text: string }) =>
    (await storedText?.(file.path)) ?? file.text;
  const relPath = (path: string) => path.slice(folder.length + 1);
  const files: { relPath: string; content: string | null; bytes?: Uint8Array }[] =
    await Promise.all(
      bundle.files
        .filter(
          (file) => file !== skillMd && (!companionPaths || companionPaths.has(relPath(file.path))),
        )
        .map(async (file) => ({ relPath: relPath(file.path), content: await text(file) })),
    );
  for (const asset of bundle.assets ?? []) {
    if (companionPaths && !companionPaths.has(relPath(asset.path))) continue;
    const bytes = await catalog.readServedSkillBytes?.(asset.path);
    if (bytes === undefined) return undefined;
    files.push({ relPath: relPath(asset.path), content: null, bytes });
  }
  const manifest = await text(skillMd);
  return {
    skillMd: manifest,
    files: files.map((file) => file.relPath),
    contentHash: skillBundleContentHash(manifest, files),
  };
}

export async function servedSkillContentHash(
  catalog: SkillCatalog,
  folder: string,
): Promise<string | undefined> {
  return (await servedSkillBundle(catalog, folder))?.contentHash;
}

export function storedSkillBundle(
  store: StudioSkillReads,
  folder: string,
  companionPaths?: ReadonlySet<string>,
) {
  return servedSkillBundle(
    store.catalog,
    folder,
    async (path) => {
      const head = await store.readStoredHead(path);
      return head.ok ? head.content : undefined;
    },
    companionPaths,
  );
}

export async function storedSkillContentHash(store: StudioSkillReads, folder: string) {
  return (await storedSkillBundle(store, folder))?.contentHash;
}

export function bundleHash(
  files: readonly { readonly path: string; readonly bytes: Uint8Array }[],
) {
  const skillMd = files.find((file) => file.path === 'SKILL.md');
  return skillBundleContentHash(
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(skillMd?.bytes),
    files
      .filter((file) => file !== skillMd)
      .map((file) => ({ relPath: file.path, content: null, bytes: file.bytes })),
  );
}

function recordOf(records: SkillImportRecords, name: string): SkillLockEntry | undefined {
  return Object.hasOwn(records, name) ? records[name] : undefined;
}

function withLocalHash(entry: SkillLockEntry, localHash: string | undefined): SkillLockEntry {
  const { localHash: _stale, ...rest } = entry;
  return localHash === undefined ? rest : { ...rest, localHash };
}

export function storedSkillProvenanceHost(options: {
  readonly records: SkillImportRecordStore;
  readonly baselines?: Pick<SkillBaselineHistory, 'revertableSkills'>;
}): StudioSkillProvenanceHost {
  const { records, baselines } = options;
  return {
    forStore: (store) => {
      const change = async (update: (current: SkillImportRecords) => SkillImportRecords) =>
        records.change(update, await store.authority());
      return {
        bundleHash,
        importedByHash: async (contentHash) =>
          Object.entries(await records.read()).find(
            ([, entry]) => entry.contentHash === contentHash,
          )?.[0],
        imported: async (record, folder) => {
          const entry: SkillLockEntry = withLocalHash(
            {
              source: sourceWithoutCredentials(record.source),
              contentHash: record.contentHash,
              files: [...record.files],
              ...(record.ref === undefined ? {} : { ref: record.ref }),
              ...(record.publisher === undefined ? {} : { publisher: record.publisher }),
              ...(record.skill === undefined ? {} : { skill: record.skill }),
              ...(record.subpath === undefined ? {} : { subpath: record.subpath }),
              ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
              importedAt: new Date().toISOString(),
              importedBy: store.importedBy,
            },
            record.localHash ?? (await storedSkillContentHash(store, folder)),
          );
          await change((current) => ({ ...current, [record.name]: entry }));
        },
        renamed: async (fromName, toName, folder) => {
          const localHash = await storedSkillContentHash(store, folder);
          await change((current) => {
            const entry = recordOf(current, fromName);
            if (entry === undefined) return current;
            const { [fromName]: _moved, ...rest } = current;
            return { ...rest, [toName]: withLocalHash(entry, localHash) };
          });
        },
        recordedSource: async (name) => {
          const entry = recordOf(await records.read(), name);
          return entry === undefined ? null : { entry, fetchFrom: entry.source };
        },
        storedSkill: (folder) => storedSkillBundle(store, folder),
        gitTracked: async () => undefined,
        reimported: async (name, entry, record, folder) => {
          const localHash = await storedSkillContentHash(store, folder);
          await change((current) => {
            const { ref: _ref, ...kept } = withRecordedFolder(
              recordOf(current, name) ?? entry,
              record.folder,
            );
            return {
              ...current,
              [name]: withLocalHash(
                {
                  ...kept,
                  contentHash: record.contentHash,
                  files: [...record.files],
                  ...(record.ref === undefined ? {} : { ref: record.ref }),
                  ...(record.baselineRef === undefined ? {} : { baselineRef: record.baselineRef }),
                  importedAt: new Date().toISOString(),
                  importedBy: store.importedBy,
                },
                record.localHash ?? localHash,
              ),
            };
          });
        },
      };
    },
    forList: (catalog) => {
      let recorded: Promise<SkillImportRecords> | undefined;
      let revertable: Promise<ReadonlySet<string>> | undefined;
      const revertableOf = (all: SkillImportRecords) => {
        revertable ??=
          baselines?.revertableSkills(
            Object.entries(all).map(([name, entry]) =>
              entry.baselineRef === undefined ? { name } : { name, baselineRef: entry.baselineRef },
            ),
          ) ?? Promise.resolve(new Set<string>());
        return revertable;
      };
      return {
        fields: async (skill) => {
          recorded ??= records.read();
          const all = await recorded;
          const entry = recordOf(all, skill.name);
          if (entry === undefined) return {};
          const current =
            entry.localHash === undefined
              ? undefined
              : await servedSkillContentHash(catalog, skill.path);
          const modified = current !== undefined && current !== entry.localHash;
          const reverts =
            entry.baselineRef !== undefined && (await revertableOf(all)).has(skill.name);
          return {
            origin: {
              source: sourceWithoutCredentials(entry.source),
              publisher: entry.publisher ?? null,
              skill: entry.skill ?? null,
              importedAt: entry.importedAt,
              autoUpdate: entry.autoUpdate ?? null,
            },
            ...(modified ? { modified: true } : {}),
            ...(reverts ? { revertable: true } : {}),
          };
        },
        flush: () => {},
      };
    },
  };
}
