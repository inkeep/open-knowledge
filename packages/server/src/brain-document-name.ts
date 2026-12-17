import {
  foldAssetName,
  isMarkdownDocFile,
  isTextDocumentBareName,
  MANAGED_ARTIFACT_PREFIX_TEMPLATE,
} from '@inkeep/openknowledge-core';
import {
  type DocumentPath,
  newPagePath,
  storedDocumentPath,
} from '@inkeep/openknowledge-core/document-path';
import {
  destinationMessage,
  type PathRefusal,
  validateDestinationPath,
} from '@inkeep/openknowledge-core/util/doc-name';
import { BrainOperationError, operationProblem } from './brain-operation-error.ts';
import { isReservedForUserTree } from './cc1-broadcast.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES, reservedBuiltinSkillTitle } from './skill-bundles.ts';
import { isAdmissibleDocumentName } from './storage/admit-doc-name.ts';
import { isStoredAssetPath } from './storage/asset-naming-policy.ts';
import type { DocRegistry } from './storage/providers.ts';

export const TEMPLATE_NAME_DETAIL = 'A __template__/ name is reserved and addresses no document.';

function reservedDocumentNameRefusal(raw: string): BrainOperationError {
  return new BrainOperationError({
    status: 400,
    type: 'urn:openknowledge:error:reserved-document-name',
    title: `'${raw}' is a reserved document name.`,
    ...(raw.startsWith(MANAGED_ARTIFACT_PREFIX_TEMPLATE)
      ? { options: { detail: TEMPLATE_NAME_DETAIL } }
      : {}),
  });
}

export function invalidDestination(refusal: PathRefusal): BrainOperationError {
  return operationProblem(400, 'invalid-request', destinationMessage(refusal));
}

export function refusedDestination(
  path: string,
  kind: 'file' | 'folder' = 'file',
  advice = 'Choose a different name or folder for the destination.',
): BrainOperationError {
  const result = validateDestinationPath(path, kind);
  return result.ok ? operationProblem(400, 'invalid-request', advice) : invalidDestination(result);
}

export function checkDestination(path: string, kind: 'file' | 'folder' = 'file'): void {
  const result = validateDestinationPath(path, kind);
  if (!result.ok) throw invalidDestination(result);
}

const SKILL_MEMBER = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)\//i;
const SKILL_FOLDER = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)$/i;

function refuseBuiltinSkill(readOnly: ReadonlySet<string>, pattern: RegExp, path: string): boolean {
  const skill = pattern.exec(path)?.[1];
  const folded = skill === undefined ? undefined : foldAssetName(skill);
  if (folded !== undefined && readOnly.has(folded))
    throw operationProblem(400, 'reserved-document-name', reservedBuiltinSkillTitle(folded));
  return skill !== undefined;
}

export function refuseBuiltinSkillMember(readOnly: ReadonlySet<string>, path: string): void {
  refuseBuiltinSkill(readOnly, SKILL_MEMBER, path);
}

export function refuseBuiltinSkillTarget(readOnly: ReadonlySet<string>, path: string): void {
  refuseBuiltinSkill(readOnly, SKILL_MEMBER, path);
  refuseBuiltinSkill(readOnly, SKILL_FOLDER, path);
}

export function refuseBuiltinSkillFile(readOnly: ReadonlySet<string>, name: string): void {
  if (!refuseBuiltinSkill(readOnly, SKILL_MEMBER, name)) return;
  const suffix = /\/(\.mdx?)$/i.exec(name)?.[1];
  if (suffix !== undefined)
    throw operationProblem(
      400,
      'invalid-request',
      `Skill file needs a name before its "${suffix}" suffix: ${name}`,
    );
}

export function admittedPath(raw: string): DocumentPath {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid document name.');
  return userDocumentPath(raw);
}

function userDocumentPath(raw: string): DocumentPath {
  if (isReservedForUserTree(raw)) throw reservedDocumentNameRefusal(raw);
  return storedDocumentPath(raw);
}

export function linkedPath(
  registry: Pick<DocRegistry, 'resolveLinkedPath'> | undefined,
  path: string,
): string {
  return registry?.resolveLinkedPath?.(path) ?? path;
}

export function linkedSourcePath(
  registry: Pick<DocRegistry, 'resolveLinkedPath' | 'symlinkAt'>,
  path: string,
): string {
  const source = linkedParentPath(registry, path);
  return registry.symlinkAt?.(source) === undefined ? linkedPath(registry, path) : source;
}

export function linkedParentPath(
  registry: Pick<DocRegistry, 'resolveLinkedPath'>,
  path: string,
): string {
  const slash = path.lastIndexOf('/');
  return slash < 0
    ? path
    : `${linkedPath(registry, path.slice(0, slash))}/${path.slice(slash + 1)}`;
}

export function storedPath(
  registry: Pick<DocRegistry, 'resolveDocSpelling' | 'resolveLinkedPath'> | undefined,
  path: DocumentPath,
): DocumentPath {
  const real = storedDocumentPath(linkedPath(registry, path));
  return registry?.resolveDocSpelling?.(real) ?? real;
}

export function admittedCreatePath(
  raw: string,
  readOnlySkills: ReadonlySet<string> = INTERNAL_BUNDLE_SKILL_NAMES,
): DocumentPath {
  const name = admittedNewPath(raw, readOnlySkills);
  if (isSupportedDocFile(name)) return name;
  if (!isMarkdownDocFile(name) && !isTextDocumentBareName(name)) return name;
  const path = newPagePath(name);
  checkDestination(path);
  return path;
}

export function admittedNewPath(
  raw: string,
  readOnlySkills: ReadonlySet<string> = INTERNAL_BUNDLE_SKILL_NAMES,
): DocumentPath {
  refuseBuiltinSkillFile(readOnlySkills, raw);
  checkDestination(raw);
  return userDocumentPath(raw);
}

export function admissiblePath(raw: string): DocumentPath | null {
  if (!isAdmissibleDocumentName(raw) || isReservedForUserTree(raw)) return null;
  return storedDocumentPath(raw);
}

export function admittedFolderName(raw: string): string {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid folder name.');
  if (isReservedForUserTree(raw))
    throw operationProblem(400, 'reserved-document-name', 'Reserved folder name.');
  return raw;
}

export function admittedAssetPath(raw: string): string {
  if (!isStoredAssetPath(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid asset path.');
  if (isReservedForUserTree(raw))
    throw operationProblem(400, 'reserved-document-name', 'Reserved asset path.');
  return raw;
}
