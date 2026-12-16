import { resolve } from 'node:path';
import {
  resolvePluginUpdateSource,
  type SkillLockEntry,
} from '@inkeep/openknowledge-core/skills-catalog';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import type {
  SkillImportRecord,
  SkillListProvenance,
  SkillProvenance,
  SkillReimportRecord,
} from '../skill-provenance.ts';
import type { ServedSkill, SkillCatalog } from './catalog.ts';
import {
  bundleHash,
  servedSkillContentHash,
  storedSkillBundle,
  storedSkillContentHash,
} from './stored-skill-provenance.ts';
import type { StudioSkillStore } from './studio-writes.ts';

export interface RecordedSkillSource {
  readonly entry: SkillLockEntry;
  readonly fetchFrom: string;
}

export interface StoredSkillBundle {
  readonly skillMd: string;
  readonly files: readonly string[];
  readonly contentHash: string;
}

export interface StudioSkillProvenance {
  bundleHash(files: readonly { readonly path: string; readonly bytes: Uint8Array }[]): string;
  importedByHash(contentHash: string): Promise<string | undefined>;
  imported(record: SkillImportRecord, folder: string): Promise<void>;
  renamed(fromName: string, toName: string, folder: string): Promise<void>;
  recordedSource(name: string, folder: string): Promise<RecordedSkillSource | null>;
  storedSkill(folder: string): Promise<StoredSkillBundle | undefined>;
  gitTracked(folder: string): Promise<boolean | undefined>;
  reimported(
    name: string,
    entry: SkillLockEntry,
    record: SkillReimportRecord,
    folder: string,
  ): Promise<void>;
}

export interface StudioSkillListProvenance {
  fields(skill: ServedSkill): Promise<SkillListProvenance>;
  flush(): void;
}

export type StudioSkillReads = Pick<StudioSkillStore, 'catalog' | 'readStoredHead'>;

export interface StudioSkillProvenanceWriter extends StudioSkillReads {
  readonly importedBy: string;
  readonly authority: () => Promise<BrainActionAuthority | undefined>;
}

export interface StudioSkillProvenanceHost {
  forStore(store: StudioSkillProvenanceWriter): StudioSkillProvenance;
  forList(catalog: SkillCatalog): StudioSkillListProvenance;
}

export function studioSkillProvenanceHost(provenance: SkillProvenance): StudioSkillProvenanceHost {
  const localHashOf = async (
    store: StudioSkillReads,
    folder: string,
    operation: 'import' | 'rename' | 'reimport',
  ) => {
    try {
      return await storedSkillContentHash(store, folder);
    } catch (err) {
      provenance.log.warn(
        { event: 'skill-provenance.local-hash-failed', operation, folder, err },
        'could not hash the stored skill; its import record goes without a local hash',
      );
      return undefined;
    }
  };
  const absDir = (folder: string) => resolve(provenance.contentDir, folder);
  return {
    forStore: (store) => ({
      bundleHash,
      importedByHash: async (contentHash) => provenance.importedByHash('project', contentHash),
      imported: async (record, folder) => {
        const localHash = record.localHash ?? (await localHashOf(store, folder, 'import'));
        const attributed = { ...record, importedBy: store.importedBy };
        await provenance.recordImport(
          'project',
          localHash === undefined ? attributed : { ...attributed, localHash },
          await store.authority(),
        );
      },
      renamed: async (fromName, toName, folder) =>
        provenance.rekey(
          'project',
          fromName,
          toName,
          await localHashOf(store, folder, 'rename'),
          await store.authority(),
        ),
      recordedSource: async (name, folder) => {
        const entry = await provenance.reimportEntry('project', name, absDir(folder));
        return entry === null
          ? null
          : { entry, fetchFrom: resolvePluginUpdateSource(entry.source, entry.pluginProvider) };
      },
      storedSkill: (folder) => storedSkillBundle(store, folder),
      gitTracked: (folder) => provenance.gitTracked(absDir(folder)),
      reimported: async (name, entry, record, folder) => {
        const localHash = await localHashOf(store, folder, 'reimport');
        await provenance.recordReimport(
          'project',
          name,
          entry,
          localHash === undefined ? record : { ...record, localHash },
          await store.authority(),
        );
      },
    }),
    forList: (catalog) => {
      const pass = provenance.listPass();
      return {
        fields: async (skill) => {
          const fields = await pass.fields({
            scope: 'project',
            name: skill.name,
            absDir: resolve(provenance.contentDir, skill.path),
            contentHash: () => servedSkillContentHash(catalog, skill.path),
          });
          return fields.origin === undefined
            ? fields
            : {
                ...fields,
                origin: {
                  ...fields.origin,
                  source: sourceWithoutCredentials(fields.origin.source),
                },
              };
        },
        flush: () => pass.flush(),
      };
    },
  };
}
