export const FOLDER_DOCUMENT_PATH_FIELD = 'docName';

const FOLDER_PATH_KEYS = [
  ['documentPath', FOLDER_DOCUMENT_PATH_FIELD],
  ['pagePath', 'pageDocName'],
] as const;

function mapFolderRecord(record: Record<string, unknown>, writing: boolean) {
  const mapped = { ...record };
  for (const [internal, wire] of FOLDER_PATH_KEYS) {
    const from = writing ? internal : wire;
    if (!Object.hasOwn(record, from)) continue;
    mapped[writing ? wire : internal] = record[from];
    delete mapped[from];
  }
  for (const key of ['args', 'value', 'event', 'state', 'stuck', 'command', 'item', 'result']) {
    if (Object.hasOwn(record, key)) mapped[key] = mapFolderValue(record[key], writing);
  }
  return mapped;
}

function mapFolderValue(value: unknown, writing: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => mapFolderValue(item, writing));
  if (value === null || typeof value !== 'object') return value;
  return mapFolderRecord(value as Record<string, unknown>, writing);
}

export function readFolderMessage(value: unknown): unknown {
  return mapFolderValue(value, false);
}

export function writeFolderMessage(value: Record<string, unknown>): Record<string, unknown> {
  return mapFolderRecord(value, true);
}

export function readFolderRequest(params: Record<string, unknown>): Record<string, unknown> {
  return mapFolderRecord(params, false);
}
