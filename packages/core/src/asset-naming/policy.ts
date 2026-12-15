import { isTypelessAssetClass, SKILL_FILE_ASSET_EXT } from '../asset-type.ts';
import { BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH } from '../constants/upload.ts';
import type { UploadIntake, UploadPlacement } from '../schemas/api/uploads.ts';
import { DEFAULT_ATTACHMENT_FOLDER_PATH } from '../settings/list.ts';
import {
  attachmentFolderForDocument,
  isUsableAttachmentFolderPath,
  normalizeAttachmentFolderPath,
} from './attachment-folder-path.ts';
import { sanitizeFilename } from './filename-sanitize.ts';
import { isStorableAssetName } from './stored-asset-path.ts';

export {
  isStorableAssetName,
  isStoredAssetPath,
  STORED_ASSET_NAME_MAX_BYTES,
} from './stored-asset-path.ts';
export { sanitizeFilename };

export const ASSET_COLLISION_SUFFIX_LIMIT = 99;

const GENERIC_PASTE_NAMES = /^(image\.(png|jpe?g|gif|webp)|Clipboard.*|Untitled.*)$/i;

const SUPERSCRIPT_DIGITS = ['\u00b9', '\u00b2', '\u00b3'];

const PORTABLE_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({ length: 9 }, (_unused, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_unused, index) => `lpt${index + 1}`),
]);

const WINDOWS_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  ...PORTABLE_RESERVED_DEVICE_NAMES,
  'conin$',
  'conout$',
  'com0',
  'lpt0',
  ...SUPERSCRIPT_DIGITS.map((digit) => `com${digit}`),
  ...SUPERSCRIPT_DIGITS.map((digit) => `lpt${digit}`),
]);

export type HostNameRules = 'windows' | 'posix';

export function hostNameRulesOf(platform: string): HostNameRules {
  return platform === 'win32' ? 'windows' : 'posix';
}

export function foldCatalogName(name: string): string {
  return name.normalize('NFC');
}

export function decomposedPathSegment(path: string): string | undefined {
  return path.split('/').find((segment) => segment !== foldCatalogName(segment));
}

export function foldAssetName(name: string): string {
  return foldCatalogName(name).toLowerCase();
}

function deviceStemOf(name: string): string {
  const dot = name.indexOf('.');
  return (dot < 0 ? name : name.slice(0, dot)).toLowerCase();
}

export function isWindowsReservedDeviceName(name: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAMES.has(deviceStemOf(name).trimEnd());
}

export function isReservedDeviceNameOn(name: string, rules: HostNameRules): boolean {
  return rules === 'windows'
    ? isWindowsReservedDeviceName(name)
    : PORTABLE_RESERVED_DEVICE_NAMES.has(deviceStemOf(name));
}

export function hasTrailingSpace(name: string): boolean {
  return name !== name.trimEnd();
}

export function isGenericPasteName(filename: string): boolean {
  return filename === '' || filename === 'upload' || GENERIC_PASTE_NAMES.test(filename);
}

export function pasteStem(now: Date, ext: string): string {
  const stamp = now
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14)
    .replace(/(\d{8})(\d{6})/, '$1-$2');
  return ext === '' ? `pasted-${stamp}` : `pasted-${stamp}.${ext}`;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
}

export function assetCollisionCandidates(name: string): readonly string[] {
  const ext = extensionOf(name);
  const stem = name.slice(0, name.length - ext.length);
  return [
    name,
    ...Array.from(
      { length: ASSET_COLLISION_SUFFIX_LIMIT },
      (_unused, index) => `${stem}-${index + 1}${ext}`,
    ),
  ];
}

export type AssetNameRefusalReason = 'reserved-name' | 'trailing-space' | 'collision-exhausted';

export type AssetPathRefusalReason = AssetNameRefusalReason | 'reserved-path';

export interface AssetNameProposal {
  readonly filename: string;
  readonly sniffedExt?: string | undefined;
  readonly now: Date;
}

export interface AssetNameRequest extends AssetNameProposal {
  readonly takenFolds: ReadonlySet<string>;
  readonly hostNameRules: HostNameRules;
}

export type AssetNameResolution =
  | { readonly ok: true; readonly name: string; readonly fold: string }
  | { readonly ok: false; readonly reason: AssetNameRefusalReason };

function pasteNameOf(request: AssetNameProposal): string {
  const sniffed = request.sniffedExt;
  const typed = sniffed !== undefined && !isTypelessAssetClass(sniffed);
  return pasteStem(request.now, typed ? sniffed : extensionOf(request.filename).slice(1));
}

export function proposeAssetName(request: AssetNameProposal): string {
  const supplied = request.filename;
  if (request.sniffedExt === SKILL_FILE_ASSET_EXT) return supplied;
  if (!isGenericPasteName(supplied)) return sanitizeFilename(supplied);
  return pasteNameOf(request);
}

export interface CloudAssetNameProposal extends AssetNameProposal {
  readonly intake?: UploadIntake | undefined;
}

export interface CloudAssetNameRequest extends CloudAssetNameProposal {
  readonly takenFolds: ReadonlySet<string>;
  readonly admits?: (candidate: string) => boolean;
}

export function takesPasteName(request: CloudAssetNameProposal): boolean {
  return (
    request.intake === 'clipboard_paste' &&
    request.sniffedExt !== SKILL_FILE_ASSET_EXT &&
    isGenericPasteName(request.filename)
  );
}

export function keepsExactName(request: CloudAssetNameProposal): boolean {
  return request.intake === 'folder_sync';
}

export function proposeCloudAssetName(request: CloudAssetNameProposal): string {
  return takesPasteName(request) ? pasteNameOf(request) : request.filename;
}

export type AssetNameShapeRefusal = Exclude<AssetNameRefusalReason, 'collision-exhausted'>;

export type AssetNameShapeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: AssetNameShapeRefusal };

export function assetNameShapeRefusalOf(
  proposed: string,
  rules: HostNameRules,
): AssetNameShapeRefusal | undefined {
  if (hasTrailingSpace(proposed)) return 'trailing-space';
  if (isReservedDeviceNameOn(proposed, rules)) return 'reserved-name';
  return undefined;
}

export function checkAssetNameShape(
  request: AssetNameProposal,
  rules: HostNameRules,
): AssetNameShapeResult {
  const reason = assetNameShapeRefusalOf(proposeAssetName(request), rules);
  return reason === undefined ? { ok: true } : { ok: false, reason };
}

function firstFreeCandidate(
  proposed: string,
  takenFolds: ReadonlySet<string>,
  admits: (candidate: string) => boolean = () => true,
): Extract<AssetNameResolution, { ok: true }> | undefined {
  for (const candidate of assetCollisionCandidates(proposed)) {
    if (!admits(candidate)) continue;
    const fold = foldAssetName(candidate);
    if (!takenFolds.has(fold)) return { ok: true, name: candidate, fold };
  }
  return undefined;
}

export function resolveAssetName(request: AssetNameRequest): AssetNameResolution {
  const proposed = proposeAssetName(request);
  const shapeRefusal = assetNameShapeRefusalOf(proposed, request.hostNameRules);
  if (shapeRefusal !== undefined) return { ok: false, reason: shapeRefusal };
  return (
    firstFreeCandidate(proposed, request.takenFolds) ?? {
      ok: false,
      reason: 'collision-exhausted',
    }
  );
}

export type CloudAssetNameShapeRefusal = 'invalid-name';

export type CloudAssetNameRefusalReason = CloudAssetNameShapeRefusal | 'collision-exhausted';

export type CloudAssetNameShapeResult =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly reason: CloudAssetNameShapeRefusal };

export type CloudAssetNameResolution =
  | { readonly ok: true; readonly name: string; readonly fold: string }
  | { readonly ok: false; readonly reason: CloudAssetNameRefusalReason };

export function checkCloudAssetName(request: CloudAssetNameProposal): CloudAssetNameShapeResult {
  const name = proposeCloudAssetName(request);
  return isStorableAssetName(name) ? { ok: true, name } : { ok: false, reason: 'invalid-name' };
}

export function resolveCloudAssetName(request: CloudAssetNameRequest): CloudAssetNameResolution {
  const checked = checkCloudAssetName(request);
  if (!checked.ok) return checked;
  const { admits } = request;
  return (
    firstFreeCandidate(
      checked.name,
      request.takenFolds,
      admits === undefined
        ? isStorableAssetName
        : (candidate) => isStorableAssetName(candidate) && admits(candidate),
    ) ?? {
      ok: false,
      reason: 'collision-exhausted',
    }
  );
}

export interface AssetFolderRequest {
  readonly attachmentFolderPath: string;
  readonly parentDocName: string;
  readonly dropTargetFolder?: string | undefined;
}

export function resolveAssetFolder(request: AssetFolderRequest): string {
  if (request.dropTargetFolder !== undefined) return request.dropTargetFolder;
  return attachmentFolderForDocument(request.attachmentFolderPath, request.parentDocName);
}

function withoutTrailingSlash(folder: string): string {
  return folder.length > 1 && folder.endsWith('/') ? folder.slice(0, -1) : folder;
}

function isAdmissibleDropTarget(folder: string): boolean {
  if (folder === '') return true;
  if (folder.includes('\\') || folder.includes('\0') || folder.startsWith('/')) return false;
  return folder
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export interface UploadFolderRequest {
  readonly parentDocName: string;
  readonly placement?: UploadPlacement | undefined;
  readonly dropTargetFolder?: string | undefined;
  readonly attachmentFolderPath?: string | undefined;
}

export function resolveUploadFolder(request: UploadFolderRequest): string | undefined {
  if (request.dropTargetFolder !== undefined) {
    const folder = withoutTrailingSlash(request.dropTargetFolder);
    if (!isAdmissibleDropTarget(folder)) return undefined;
    return folder;
  }
  const configured =
    request.placement === 'parent_dir'
      ? BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH
      : (request.attachmentFolderPath ?? DEFAULT_ATTACHMENT_FOLDER_PATH);
  if (!isUsableAttachmentFolderPath(configured)) return undefined;
  const folder = resolveAssetFolder({
    attachmentFolderPath: normalizeAttachmentFolderPath(configured),
    parentDocName: request.parentDocName,
  });
  return folder.split(/[/\\]/).includes('..') ? undefined : folder;
}

export interface UploadPlacementRequest {
  readonly folder?: string | undefined;
  readonly parentDocName?: string | undefined;
  readonly placement?: UploadPlacement | undefined;
}

function placedByAttachmentSetting(request: UploadPlacementRequest): boolean {
  return request.folder === undefined && request.placement !== 'parent_dir';
}

export function uploadAnchorDocument(request: UploadPlacementRequest): string | undefined {
  const { parentDocName } = request;
  return parentDocName !== undefined && parentDocName !== '' && placedByAttachmentSetting(request)
    ? parentDocName
    : undefined;
}

export async function resolveUploadPlacement(
  request: UploadPlacementRequest,
  attachmentFolderPath: (() => Promise<string>) | undefined,
): Promise<string | undefined> {
  const readsSetting = placedByAttachmentSetting(request);
  return resolveUploadFolder({
    parentDocName: request.parentDocName ?? '',
    placement: request.placement,
    dropTargetFolder: request.folder,
    attachmentFolderPath: readsSetting ? await attachmentFolderPath?.() : undefined,
  });
}
