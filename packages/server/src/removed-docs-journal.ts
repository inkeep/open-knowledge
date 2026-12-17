import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLocalDir } from './config/paths.ts';
import {
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmSync,
  tracedWriteFileSync,
} from './fs-traced.ts';
import { getLogger } from './logger.ts';
import type { RemovalEntry } from './recently-removed-docs.ts';

const log = getLogger('removed-docs-journal');

const REMOVED_DOCS_JOURNAL_FILENAME = 'removed-docs.json';

const STORED_PATH = 'docName';
const STORED_TARGET = 'newDocName';

type JournalEntry = {
  [STORED_PATH]: string;
  addedAt: number;
} & ({ kind: 'renamed'; [STORED_TARGET]: string } | { kind: 'deleted' });

interface RemovedDocsJournal {
  version: 2;
  entries: JournalEntry[];
}

export function removedDocsJournalPath(brainDir: string): string {
  return join(getLocalDir(brainDir), REMOVED_DOCS_JOURNAL_FILENAME);
}

function isJournalEntry(value: unknown): value is JournalEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  const path = entry[STORED_PATH];
  if (typeof path !== 'string' || path.length === 0) return false;
  if (typeof entry.addedAt !== 'number') return false;
  if (entry.kind === 'deleted') return true;
  if (entry.kind === 'renamed') return typeof entry[STORED_TARGET] === 'string';
  return false;
}

export function loadRemovedDocsJournal(brainDir: string): Array<[DocumentPath, RemovalEntry]> {
  const path = removedDocsJournalPath(brainDir);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RemovedDocsJournal>;
    if (parsed.version !== 2 || !Array.isArray(parsed.entries)) {
      log.warn({ path }, '[removed-docs-journal] unrecognized journal shape — ignoring');
      return [];
    }
    const entries: Array<[DocumentPath, RemovalEntry]> = [];
    for (const raw of parsed.entries) {
      if (!isJournalEntry(raw)) continue;
      const { kind, addedAt } = raw;
      entries.push([
        storedDocumentPath(raw[STORED_PATH]),
        kind === 'renamed'
          ? { kind, addedAt, newDocumentPath: storedDocumentPath(raw[STORED_TARGET]) }
          : { kind, addedAt },
      ]);
    }
    return entries;
  } catch (err) {
    log.warn({ path, err }, '[removed-docs-journal] failed to read journal — ignoring');
    return [];
  }
}

export function saveRemovedDocsJournal(
  brainDir: string,
  entries: ReadonlyArray<[DocumentPath, RemovalEntry]>,
): void {
  if (!existsSync(brainDir)) {
    log.warn(
      { projectDir: brainDir },
      '[removed-docs-journal] project folder is gone, journal not saved',
    );
    return;
  }
  const path = removedDocsJournalPath(brainDir);
  const journal: RemovedDocsJournal = {
    version: 2,
    entries: entries.map(([path, entry]) => ({
      [STORED_PATH]: path,
      addedAt: entry.addedAt,
      ...(entry.kind === 'renamed'
        ? { kind: entry.kind, [STORED_TARGET]: entry.newDocumentPath }
        : { kind: entry.kind }),
    })),
  };
  tracedMkdirSync(dirname(path), { recursive: true, mode: cloudStateDirectoryMode(dirname(path)) });
  const tmpPath = `${path}.tmp`;
  tracedRmSync(tmpPath, { force: true });
  tracedWriteFileSync(tmpPath, JSON.stringify(journal), { encoding: 'utf-8', flag: 'wx' });
  tracedRenameSync(tmpPath, path);
}
