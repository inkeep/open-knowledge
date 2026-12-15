import {
  foldAssetName,
  isMarkdownDocFile,
  isTextDocumentBareName,
  MANAGED_ARTIFACT_PREFIX_TEMPLATE,
} from '@inkeep/openknowledge-core';
import { BrainOperationError, operationProblem } from './brain-operation-error.ts';
import { isReservedForUserTree } from './cc1-broadcast.ts';
import { type DocExtensions, stripDocExtension } from './doc-extensions.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES, reservedBuiltinSkillTitle } from './skill-bundles.ts';
import { isAdmissibleDocumentName } from './storage/admit-doc-name.ts';
import { isStoredAssetPath } from './storage/asset-naming-policy.ts';
import type { DocFileSuffix, DocRegistry } from './storage/providers.ts';

export const TEMPLATE_NAME_DETAIL = 'A __template__/ name is reserved and addresses no document.';

function reservedDocNameRefusal(raw: string, name: string): BrainOperationError {
  return new BrainOperationError({
    status: 400,
    type: 'urn:openknowledge:error:reserved-doc-name',
    title: `'${raw}' is a reserved document name.`,
    ...(name.startsWith(MANAGED_ARTIFACT_PREFIX_TEMPLATE)
      ? { options: { detail: TEMPLATE_NAME_DETAIL } }
      : {}),
  });
}

export function createSuffix(path: string, name: string): DocFileSuffix {
  if (path.toLowerCase().endsWith('.mdx')) return '.mdx';
  if (path.toLowerCase().endsWith('.md')) return '.md';
  return isMarkdownDocFile(name) || isTextDocumentBareName(name) ? '.md' : '';
}

const SKILL_MEMBER = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)\//i;
const SKILL_FOLDER = /^\.[A-Za-z0-9_-]+\/skills\/([^/]+)$/i;

function refuseBuiltinSkill(readOnly: ReadonlySet<string>, pattern: RegExp, path: string): boolean {
  const skill = pattern.exec(path)?.[1];
  const folded = skill === undefined ? undefined : foldAssetName(skill);
  if (folded !== undefined && readOnly.has(folded))
    throw operationProblem(400, 'reserved-doc-name', reservedBuiltinSkillTitle(folded));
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

export function admittedName(
  docExtensions: Pick<DocExtensions, 'canonicalDocName'>,
  raw: string,
): string {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid document name.');
  const name = docExtensions.canonicalDocName(raw);
  if (isReservedForUserTree(name)) throw reservedDocNameRefusal(raw, name);
  return name;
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

export function storedDocName(
  registry: Pick<DocRegistry, 'resolveDocSpelling' | 'resolveLinkedPath'> | undefined,
  name: string,
): string {
  const real = linkedPath(registry, name);
  const spelled = registry?.resolveDocSpelling?.(real);
  if (spelled !== undefined || real === name) return spelled ?? real;
  return registry?.resolveDocSpelling?.(stripDocExtension(real)) ?? real;
}

export function admittedCreateName(
  raw: string,
  readOnlySkills: ReadonlySet<string> = INTERNAL_BUNDLE_SKILL_NAMES,
): string {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid document name.');
  const name = stripDocExtension(raw);
  refuseBuiltinSkillFile(readOnlySkills, raw);
  if (name === '' || name.endsWith('/'))
    throw operationProblem(400, 'invalid-request', 'Invalid document name.');
  if (isReservedForUserTree(name)) throw reservedDocNameRefusal(raw, name);
  return name;
}

export function admissibleName(
  docExtensions: Pick<DocExtensions, 'canonicalDocName'>,
  raw: string,
): string | null {
  if (!isAdmissibleDocumentName(raw)) return null;
  const name = docExtensions.canonicalDocName(raw);
  return isReservedForUserTree(name) ? null : name;
}

export function admittedNewDocName(
  raw: string,
  readOnlySkills: ReadonlySet<string> = INTERNAL_BUNDLE_SKILL_NAMES,
): string {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid document name.');
  refuseBuiltinSkillFile(readOnlySkills, raw);
  if (isReservedForUserTree(raw)) throw reservedDocNameRefusal(raw, raw);
  return raw;
}

export function admittedFolderName(raw: string): string {
  if (!isAdmissibleDocumentName(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid folder name.');
  if (isReservedForUserTree(raw))
    throw operationProblem(400, 'reserved-doc-name', 'Reserved folder name.');
  return raw;
}

export function admittedAssetPath(raw: string): string {
  if (!isStoredAssetPath(raw))
    throw operationProblem(400, 'invalid-request', 'Invalid asset path.');
  if (isReservedForUserTree(raw))
    throw operationProblem(400, 'reserved-doc-name', 'Reserved asset path.');
  return raw;
}
