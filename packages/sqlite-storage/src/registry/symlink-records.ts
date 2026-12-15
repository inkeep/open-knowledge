import { posix } from 'node:path';
import {
  hasGitSegment,
  isAbsoluteLinkTarget,
  isAdmissibleDocumentName,
  isGitOrSecretInboundPath,
} from '@inkeep/openknowledge-core/route-admit';
import type { OperationAttributes } from '@inkeep/openknowledge-server/operation-tracing';
import type {
  BrainActionAuthority,
  DocMutationAttribution,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { SymlinkTargetKind } from '../db/schema.ts';
import { isReservedDocName } from './catalog/names.ts';

export interface SymlinkRecord {
  readonly symlinkId: string;
  readonly path: string;
  readonly target: string;
  readonly targetKind: SymlinkTargetKind;
}

export interface SymlinkTargetState {
  readonly targetKind: 'folder' | 'document' | 'asset' | 'unknown';
  readonly broken: boolean;
}

export type SymlinkPathRefusal =
  | 'invalid-path'
  | 'parent-not-found'
  | 'name-taken'
  | 'reserved-path';

export type SymlinkCreateRefusal =
  | SymlinkPathRefusal
  | 'absolute-target'
  | 'outside-project'
  | 'loop'
  | 'into-own-ancestor'
  | 'kind-mismatch';

export interface SymlinkCreateRequest {
  readonly path: string;
  readonly target: string;
  readonly attribution: DocMutationAttribution;
  readonly authority?: BrainActionAuthority;
  readonly origin?: OperationAttributes['origin'];
}

export type SymlinkCreateResult =
  | { readonly ok: true; readonly record: SymlinkRecord }
  | { readonly ok: false; readonly reason: SymlinkCreateRefusal };

export interface SymlinkRemoveRequest {
  readonly path: string;
  readonly attribution: DocMutationAttribution;
  readonly authority?: BrainActionAuthority;
  readonly origin?: OperationAttributes['origin'];
  readonly expectedSymlinkId?: string;
}

export type SymlinkRemoveResult =
  | { readonly ok: true; readonly record: SymlinkRecord }
  | { readonly ok: false; readonly reason: 'not-found' };

export interface SymlinkRenameRequest {
  readonly from: string;
  readonly to: string;
  readonly attribution: DocMutationAttribution;
  readonly authority?: BrainActionAuthority;
  readonly origin?: OperationAttributes['origin'];
}

export interface SymlinkRepointRequest {
  readonly path: string;
  readonly target: string;
  readonly attribution: DocMutationAttribution;
  readonly authority?: BrainActionAuthority;
  readonly origin?: OperationAttributes['origin'];
}

export type SymlinkRepointResult =
  | { readonly ok: true; readonly record: SymlinkRecord }
  | { readonly ok: false; readonly reason: SymlinkCreateRefusal | 'not-found' };

export type SymlinkRenameResult =
  | { readonly ok: true; readonly from: string; readonly record: SymlinkRecord }
  | { readonly ok: false; readonly reason: SymlinkPathRefusal | 'not-found' };

export function symlinkPathIsValid(path: string): boolean {
  return (
    path.length > 0 &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

export function isReservedLinkPath(path: string): boolean {
  return isGitOrSecretInboundPath(path, null) || isReservedDocName(path);
}

export function symlinkRecordRefusal(
  path: string,
  target: string,
): 'invalid-path' | 'reserved-path' | 'absolute-target' | 'outside-project' | undefined {
  if (!symlinkPathIsValid(path) || !isAdmissibleDocumentName(path)) return 'invalid-path';
  if (target.length === 0 || target.includes('\0') || target.includes('\\')) return 'invalid-path';
  if (isReservedLinkPath(path)) return 'reserved-path';
  if (isAbsoluteLinkTarget(target)) return 'absolute-target';
  const lexical = posix.normalize(posix.join(posix.dirname(path), target));
  if (lexical === '..' || lexical.startsWith('../')) return 'outside-project';
  if (hasGitSegment(lexical) || isReservedDocName(lexical)) return 'reserved-path';
  return undefined;
}

export function isAncestorOrSelf(folder: string, path: string): boolean {
  return folder === '' || path === folder || path.startsWith(`${folder}/`);
}
