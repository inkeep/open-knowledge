import type { ArchivePrunePassMode } from '../doclog/archive-prune-pass.ts';
import { type Archive, type ArchiveStore, NULL_ARCHIVE } from './archive.ts';

export type DocLogArchive =
  | { readonly mode: 'off'; readonly archive: Archive }
  | { readonly mode: ArchivePrunePassMode; readonly archive: ArchiveStore };

export const ARCHIVE_OFF: DocLogArchive = Object.freeze({ mode: 'off', archive: NULL_ARCHIVE });
