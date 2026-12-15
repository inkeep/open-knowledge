import { isReservedCatalogPath } from '@inkeep/openknowledge-core';
import { operationProblem } from '../brain-operation-error.ts';
import { isReservedForUserTree } from '../cc1-broadcast.ts';
import { isAdmissibleDocumentName } from '../storage/admit-doc-name.ts';

export function importFolder(path: string): string {
  const folder = path.replace(/\/+$/, '');
  const segments = folder.split('/');
  if (
    folder === '' ||
    !folder.isWellFormed() ||
    folder.includes('\0') ||
    folder.includes('\\') ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    !isAdmissibleDocumentName(folder)
  )
    throw operationProblem(
      400,
      'invalid-request',
      `path ${JSON.stringify(path)} is not a folder inside the brain; name one such as .claude/skills.`,
    );
  if (isReservedForUserTree(folder) || isReservedCatalogPath(folder))
    throw operationProblem(
      400,
      'invalid-request',
      `path ${JSON.stringify(path)} is a reserved folder; import into a skills folder such as .claude/skills.`,
    );
  return folder;
}
