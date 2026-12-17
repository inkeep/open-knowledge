import { basename } from 'node:path';
import type {
  LocalBrainUnavailableReason,
  LocalEndpointHandlerOutputs,
  LocalListedBrain,
} from '@inkeep/openknowledge-core/local-api';
import { epochMillisToIso } from '@inkeep/openknowledge-core/public-api';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import type { FirstImportStatus } from '../../brain-checks/first-import.ts';
import type { CheckedBrain } from '../../brain-checks/questions.ts';

type LocalBrainAvailability =
  LocalEndpointHandlerOutputs['brains']['list']['items'][number]['availability'];

type DiscoveryReason = Extract<LocalBrainEntry, { readonly kind: 'unavailable' }>['reason'];

const unavailable = (reason: LocalBrainUnavailableReason): LocalBrainAvailability => ({
  kind: 'unavailable',
  reason,
});

const AVAILABILITY_BY_REASON: Readonly<Record<DiscoveryReason, LocalBrainAvailability | null>> = {
  converted: null,
  'unknown-layout': null,
  'import-incomplete': { kind: 'setup_incomplete' },
  'not-yet-named': { kind: 'available' },
  'folder-missing': unavailable('folder-missing'),
  'folder-changed': unavailable('folder-missing'),
  'folder-unreadable': { kind: 'unchecked' },
  'marker-unreadable': { kind: 'unchecked' },
  'database-busy': { kind: 'unchecked' },
  'not-answered': { kind: 'unchecked' },
  'folder-newer-release': unavailable('newer-version'),
  'newer-schema': unavailable('newer-version'),
  'unreadable-database': unavailable('damaged'),
  'legacy-database-only': null,
};

const AVAILABILITY_BY_FIRST_IMPORT: Readonly<Record<FirstImportStatus, LocalBrainAvailability>> = {
  running: { kind: 'setting_up' },
  'not-running': { kind: 'setup_incomplete' },
  unreadable: { kind: 'setup_incomplete' },
};

const firstImportAvailability = (status: FirstImportStatus | undefined): LocalBrainAvailability =>
  AVAILABILITY_BY_FIRST_IMPORT[status ?? 'unreadable'];

export function listedBrains(checked: readonly CheckedBrain[]): LocalListedBrain[] {
  return checked.flatMap(({ entry, firstImport }): LocalListedBrain[] => {
    const folder = entry.contentRoot ?? null;
    const availability: LocalBrainAvailability | null =
      entry.kind === 'imported'
        ? entry.opening
          ? firstImportAvailability(firstImport)
          : { kind: 'available' }
        : entry.reason === 'import-incomplete' && folder !== null
          ? firstImportAvailability(firstImport)
          : AVAILABILITY_BY_REASON[entry.reason];
    if (availability === null || entry.projectId === undefined) return [];
    return [
      {
        id: entry.projectId,
        name: entry.name ?? (folder === null ? (entry.alias ?? entry.projectId) : basename(folder)),
        description: entry.description ?? '',
        lastOpenedAt:
          entry.lastOpenedAt === undefined ? null : epochMillisToIso(entry.lastOpenedAt),
        createdAt: entry.createdAt === undefined ? null : epochMillisToIso(entry.createdAt),
        folder,
        availability,
      },
    ];
  });
}
