import { createHash } from 'node:crypto';
import { carryLocalPrincipalId } from '@inkeep/openknowledge-core';
import { isAgentWriterId, isSystemWriterId } from '@inkeep/openknowledge-core/utils/identity';

export { isSystemWriterId };

export const IMPORTED_CONTRIBUTOR_DISPLAY_NAME = 'Imported contributor';
export const IMPORTED_CONTRIBUTOR_SOURCE = 'local-import';

export type ImportPrincipalMode = 'local' | 'verbatim';

export interface ImportPrincipalContext {
  readonly ownerSubject: string;
  readonly ownerLocalIds: ReadonlySet<string>;
  readonly mode?: ImportPrincipalMode;
}

export type ImportPrincipalClass = 'owner' | 'system' | 'agent' | 'imported' | 'verbatim';

export interface MappedPrincipal {
  readonly id: string;
  readonly kind: ImportPrincipalClass;
  readonly original: string;
}

export function normalizeOwnerLocalIds(ids: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const id of ids) {
    const carried = carryLocalPrincipalId(id);
    if (carried) out.add(carried);
  }
  return out;
}

export function importedContributorId(original: string): string {
  return createHash('sha256')
    .update(`ok-import-contributor\0${original}`)
    .digest('hex')
    .slice(0, 32);
}

const IMPORTED_CONTRIBUTOR_ID = /^[0-9a-f]{32}$/;

export function isImportedContributorId(id: string): boolean {
  return IMPORTED_CONTRIBUTOR_ID.test(id);
}

export function mapImportPrincipal(id: string, context: ImportPrincipalContext): MappedPrincipal {
  if (id === context.ownerSubject) return { id, kind: 'owner', original: id };
  if (context.mode === 'verbatim') return { id, kind: 'verbatim', original: id };
  const carried = carryLocalPrincipalId(id);
  if (carried && context.ownerLocalIds.has(carried))
    return { id: context.ownerSubject, kind: 'owner', original: id };
  if (isSystemWriterId(id)) return { id, kind: 'system', original: id };
  if (isAgentWriterId(id)) return { id, kind: 'agent', original: id };
  return { id: importedContributorId(id), kind: 'imported', original: id };
}

export function mapNullableImportPrincipal(
  id: string | null,
  context: ImportPrincipalContext,
): string | null {
  return id === null ? null : mapImportPrincipal(id, context).id;
}
