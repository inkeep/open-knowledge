import type {
  BrainSkillUnservableReason,
  PublicApiHandlerOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { hostOf, type StudioSkillEntry } from '../skills-served/studio-reads.ts';

export type BrainSkillRecord = PublicApiHandlerOutputs['brains']['skills']['get'];

function skillRecord(
  entry: StudioSkillEntry,
  forks: readonly StudioSkillEntry[],
): BrainSkillRecord {
  return {
    name: entry.name,
    description: entry.description ?? null,
    path: entry.path,
    hosts: [...entry.hosts],
    symlinkedHosts: [...(entry.symlinkedHosts ?? [])],
    forks: forks.map((fork) => ({
      host: hostOf(fork.path.replace(/\/SKILL\.md$/, '')) ?? fork.hosts[0] ?? 'agents',
      path: fork.path,
      description: fork.description ?? null,
    })),
    filePaths: [...(entry.filePaths ?? [])],
    size: entry.size ?? null,
    unservableReason:
      entry.unservableReason === undefined
        ? null
        : (entry.unservableReason.replaceAll('-', '_') as BrainSkillUnservableReason),
    managed: entry.managed === true,
    origin:
      entry.origin === undefined
        ? null
        : {
            source: entry.origin.source,
            publisher: entry.origin.publisher ?? null,
            skill: entry.origin.skill ?? null,
            marketplaceUrl: entry.origin.marketplaceUrl ?? null,
            importedAt: entry.origin.importedAt,
            autoUpdate: entry.origin.autoUpdate ?? null,
          },
    modified: entry.modified === true,
    revertable: entry.revertable === true,
    plugin: entry.plugin === undefined ? null : { ...entry.plugin, url: entry.plugin.url ?? null },
    ...(entry.files === undefined ? {} : { files: entry.files }),
  };
}

export function skillRecords(entries: readonly StudioSkillEntry[]): BrainSkillRecord[] {
  return [...Map.groupBy(entries, (entry) => entry.name).values()].flatMap(([first, ...forks]) =>
    first === undefined ? [] : [skillRecord(first, forks)],
  );
}
