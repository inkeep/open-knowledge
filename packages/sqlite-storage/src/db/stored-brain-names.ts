import type { BrainQueryable } from './contract.ts';

export interface StoredBrainNames {
  readonly brains: 'brains' | 'projects';
  readonly brainId: 'brain_id' | 'project_id';
  readonly brainConfig: 'brain_config' | 'project_config';
}

const BRAIN_NAMES: StoredBrainNames = {
  brains: 'brains',
  brainId: 'brain_id',
  brainConfig: 'brain_config',
};

const PROJECT_NAMES: StoredBrainNames = {
  brains: 'projects',
  brainId: 'project_id',
  brainConfig: 'project_config',
};

export const STORED_BRAIN_NAMES_QUERY =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('brains', 'projects')";

export function storedBrainNames(tables: Iterable<{ readonly name: unknown }>): StoredBrainNames {
  const names = new Set([...tables].map((table) => table.name));
  return names.has('projects') && !names.has('brains') ? PROJECT_NAMES : BRAIN_NAMES;
}

export async function readStoredBrainNames(db: BrainQueryable): Promise<StoredBrainNames> {
  return storedBrainNames((await db.query<{ name: string }>(STORED_BRAIN_NAMES_QUERY)).rows);
}

const LEGACY_DOC_FILE_NAME = "name || CASE WHEN extension IS NULL THEN '.md' ELSE extension END";

export async function readStoredDocFileName(db: BrainQueryable): Promise<string> {
  const { rows } = await db.query(
    "SELECT 1 FROM pragma_table_info('docs') WHERE name = 'extension'",
  );
  return rows.length > 0 ? LEGACY_DOC_FILE_NAME : 'name';
}
