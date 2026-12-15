import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { wikiLinkStem } from './doc-extensions.ts';

const FIXED_HUB_BASENAMES: readonly string[] = ['INDEX', 'README', 'REPORT', 'SPEC'];

const MAX_CANDIDATES = 3;

export function findHubCandidates(
  target: DocumentPath,
  documents: Iterable<DocumentPath>,
): DocumentPath[] {
  const candidates: DocumentPath[] = [];
  const push = (path: DocumentPath | undefined): void => {
    if (path === undefined || path === target || candidates.includes(path)) return;
    candidates.push(path);
  };

  const byStem = documentsByStem(documents);

  let folder = parentFolder(target);
  while (true) {
    for (const base of FIXED_HUB_BASENAMES) {
      push(byStem.get(joinPath(folder, base)));
      if (candidates.length >= MAX_CANDIDATES) return candidates;
    }
    if (folder !== '') {
      push(byStem.get(joinPath(folder, basename(folder))));
      if (candidates.length >= MAX_CANDIDATES) return candidates;
    }
    if (folder === '') break;
    folder = parentFolder(folder);
  }

  return candidates;
}

function documentsByStem(documents: Iterable<DocumentPath>): {
  get(stem: string): DocumentPath | undefined;
} {
  const exact = new Map<string, DocumentPath>();
  const folded = new Map<string, DocumentPath>();
  for (const path of documents) {
    const stem = wikiLinkStem(path);
    if (!exact.has(stem)) exact.set(stem, path);
    const key = stem.toLowerCase();
    if (!folded.has(key)) folded.set(key, path);
  }
  return { get: (stem) => exact.get(stem) ?? folded.get(stem.toLowerCase()) };
}

function parentFolder(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
}

function basename(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? path : path.slice(idx + 1);
}

function joinPath(folder: string, base: string): string {
  return folder === '' ? base : `${folder}/${base}`;
}
