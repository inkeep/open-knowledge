import type { FolderDatabasesJson, RemovalJson } from './removal-render.ts';

// @ts-expect-error -- a failed lookup lists no databases, so a script never reads its empty lists as none found.
const _failedWithDatabases: FolderDatabasesJson = {
  databaseLookup: 'failed',
  keptDatabases: ['/state/projects/p/project.sqlite'],
  uninspectableDatabases: [],
};
void _failedWithDatabases;

const _uninstallWithLookup: RemovalJson = {
  scope: 'uninstall',
  mode: 'dry-run',
  planned: [],
  attachedClients: [],
  // @ts-expect-error -- only deinit looks for the folder's databases, so an uninstall result carries no lookup.
  databaseLookup: 'complete',
  keptDatabases: [],
  uninspectableDatabases: [],
};
void _uninstallWithLookup;

const _deinitWithLookup: RemovalJson = {
  scope: 'deinit',
  mode: 'dry-run',
  planned: [],
  attachedClients: [],
  databaseLookup: 'failed',
  keptDatabases: [],
  uninspectableDatabases: [],
};
void _deinitWithLookup;
