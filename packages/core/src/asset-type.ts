import { mimes } from 'mrmime';
import {
  ASSET_EXTENSIONS,
  BINARY_EXECUTABLE_EXTENSIONS,
  type InlineAssetMediaKind,
  mediaKindForSidebarAssetExtension,
  SANDBOXED_HTML_EXTENSIONS,
} from './constants/upload.ts';
import { stripNameForDownload } from './unsafe-name-characters.ts';
import { extensionOf } from './utils/extension.ts';

Object.assign(mimes, {
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  flac: 'audio/flac',
  toml: 'application/toml',
  lock: 'text/plain',
  '7z': 'application/x-7z-compressed',
  tar: 'application/x-tar',
  rar: 'application/vnd.rar',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  pages: 'application/vnd.apple.pages',
  numbers: 'application/vnd.apple.numbers',
  key: 'application/vnd.apple.keynote',
  mobi: 'application/x-mobipocket-ebook',
});

export const SKILL_FILE_ASSET_EXT = 'skillfile';

export const TEXT_ASSET_CLASS = 'text';

export const GENERIC_ASSET_CLASS = 'generic';

const PUBLIC_ASSET_CLASSES: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'apng',
  'heic',
  'heif',
  'tiff',
  'bmp',
  'ico',
  'mp4',
  'webm',
  'mov',
  'm4v',
  'mkv',
  'avi',
  'flv',
  'wmv',
  'mpeg',
  'mpg',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'aac',
  'opus',
  'pdf',
]);

export function isPublicAssetClass(assetClass: string): boolean {
  return PUBLIC_ASSET_CLASSES.has(assetClass);
}

export function assetContentTypeForExt(ext: string): string | null {
  return mimes[ext] ?? null;
}

export const CLOUD_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(
  [...ASSET_EXTENSIONS].filter((ext) => !SANDBOXED_HTML_EXTENSIONS.has(ext)),
);

const TYPELESS_ASSET_CLASSES: ReadonlySet<string> = new Set([
  SKILL_FILE_ASSET_EXT,
  TEXT_ASSET_CLASS,
  GENERIC_ASSET_CLASS,
]);

export function isTypelessAssetClass(assetClass: string): boolean {
  return TYPELESS_ASSET_CLASSES.has(assetClass);
}

const TEXTUAL_MEDIA_TYPE =
  /^(?:text\/|application\/(?:[a-z0-9.-]+\+)?(?:json|xml|yaml|x-yaml|toml)(?:;|$))/;

export function isTextualAssetClass(assetClass: string): boolean {
  if (assetClass === TEXT_ASSET_CLASS) return true;
  const type = assetContentTypeForExt(assetClass);
  return type !== null && TEXTUAL_MEDIA_TYPE.test(type);
}

const DRAWABLE_RASTER_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'apng',
  'bmp',
  'ico',
]);

const DRAWABLE_IMAGE_CLASSES: ReadonlySet<string> = new Set([...DRAWABLE_RASTER_EXTENSIONS, 'svg']);

type PlayableMediaKind = Extract<InlineAssetMediaKind, 'pdf' | 'video' | 'audio'>;

type TextPresentationKind = Extract<InlineAssetMediaKind, 'text' | 'mermaid' | 'excalidraw'>;

function playableKindOf(kind: InlineAssetMediaKind | null): PlayableMediaKind | null {
  return kind === 'pdf' || kind === 'video' || kind === 'audio' ? kind : null;
}

function textPresentationKindOf(kind: InlineAssetMediaKind | null): TextPresentationKind | null {
  return kind === 'text' || kind === 'mermaid' || kind === 'excalidraw' ? kind : null;
}

function storedNameExtension(name: string): string {
  const leaf = name.slice(name.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  return dot === -1 ? '' : leaf.slice(dot + 1).toLowerCase();
}

function typedAssetClassMediaKind(
  assetClass: string,
  nameKind: InlineAssetMediaKind | null,
): InlineAssetMediaKind | null {
  if (DRAWABLE_IMAGE_CLASSES.has(assetClass)) return 'image';
  const playableKind = playableKindOf(mediaKindForSidebarAssetExtension(assetClass));
  if (playableKind !== null) return playableKind;
  return isTextualAssetClass(assetClass) ? textPresentationKindOf(nameKind) : null;
}

export function storedAssetMediaKind({
  assetClass,
  name,
}: {
  readonly assetClass: string | undefined;
  readonly name: string;
}): InlineAssetMediaKind | null {
  const extension = storedNameExtension(name);
  const nameKind = mediaKindForSidebarAssetExtension(extension);
  switch (assetClass) {
    case undefined:
      return DRAWABLE_RASTER_EXTENSIONS.has(extension) ? 'image' : nameKind;
    case TEXT_ASSET_CLASS:
      return nameKind === 'mermaid' ? 'mermaid' : 'text';
    case GENERIC_ASSET_CLASS:
      return null;
    case SKILL_FILE_ASSET_EXT:
      return DRAWABLE_RASTER_EXTENSIONS.has(extension) ? 'image' : playableKindOf(nameKind);
    default:
      return typedAssetClassMediaKind(assetClass, nameKind);
  }
}

const NON_TEXT_ASSET_CLASSES: ReadonlySet<string> = new Set([
  GENERIC_ASSET_CLASS,
  'png',
  'apng',
  'jpg',
  'tiff',
  'ico',
  'mkv',
  'webm',
  'mpg',
  'aac',
  'gz',
  '7z',
  'ttf',
  'otf',
  'eot',
  'pdf',
]);

export function isNonTextAssetClass(assetClass: string): boolean {
  return NON_TEXT_ASSET_CLASSES.has(assetClass);
}

function nameClaimsBinaryKind(name: string): boolean {
  const ext = extensionOf(name);
  if (BINARY_EXECUTABLE_EXTENSIONS.has(ext)) return true;
  if (!CLOUD_ASSET_EXTENSIONS.has(ext)) return false;
  const type = assetContentTypeForExt(ext);
  return type === null || !TEXTUAL_MEDIA_TYPE.test(type);
}

const NAMELESS_DOWNLOAD_STEM = 'file';

const TEXT_DOWNLOAD_EXT = 'txt';

function downloadStemOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot <= 0 ? name : name.slice(0, dot);
  return stem === '' ? NAMELESS_DOWNLOAD_STEM : stem;
}

export function downloadExtensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

function sameDownloadKind(extension: string, servedExtension: string): boolean {
  if (extension.toLowerCase() === servedExtension.toLowerCase()) return true;
  const kind = assetContentTypeForExt(extension.slice(1).toLowerCase());
  return kind !== null && kind === assetContentTypeForExt(servedExtension.slice(1).toLowerCase());
}

export function displayNameWithServedExtension(displayName: string, servedName: string): string {
  const servedExtension = downloadExtensionOf(servedName);
  const extension = downloadExtensionOf(displayName);
  return servedExtension === '' ||
    (extension !== '' && sameDownloadKind(extension, servedExtension))
    ? displayName
    : `${displayName}${servedExtension}`;
}

const REQUESTED_DOWNLOAD_NAME_MAX_BYTES = 255;

const utf8 = new TextEncoder();

export function requestedDownloadName(
  requested: string | null,
  servedName: string,
): string | undefined {
  const name = stripNameForDownload(requested ?? '').trim();
  if (name === '' || downloadExtensionOf(servedName) === '') return undefined;
  return displayNameWithServedExtension(name, servedName);
}

export function fitsRequestedDownloadName(name: string): boolean {
  return utf8.encode(name).byteLength <= REQUESTED_DOWNLOAD_NAME_MAX_BYTES;
}

export function assetDownloadName(storedName: string, assetClass: string): string {
  const clean = stripNameForDownload(storedName);
  if (assetClass === TEXT_ASSET_CLASS && nameClaimsBinaryKind(clean))
    return `${downloadStemOf(clean)}.${TEXT_DOWNLOAD_EXT}`;
  if (isTypelessAssetClass(assetClass)) return clean || NAMELESS_DOWNLOAD_STEM;
  return `${downloadStemOf(clean)}.${assetClass}`;
}

const ZIP_CONTAINER_ASSET_CLASSES: ReadonlySet<string> = new Set([
  'zip',
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
  'epub',
]);

export function isZipContainerAssetClass(assetClass: string): boolean {
  return ZIP_CONTAINER_ASSET_CLASSES.has(assetClass);
}

export function cloudAssetContentType(ext: string): string {
  if (TYPELESS_ASSET_CLASSES.has(ext)) return 'application/octet-stream';
  return assetContentTypeForExt(ext) ?? 'application/octet-stream';
}

export function cloudUploadContentType(assetClass: string): string {
  return assetClass === TEXT_ASSET_CLASS ? 'text/plain' : cloudAssetContentType(assetClass);
}

export const SNIFF_HEAD_BYTES = 4100;

const SNIFF_EXT_ALIASES: ReadonlyMap<string, string> = new Map([
  ['tif', 'tiff'],
  ['tar.gz', 'gz'],
]);

const SVG_PROBE_BYTES = 256;

const TIFF_SIGNATURES: readonly (readonly number[])[] = [
  [0x49, 0x49, 0x2a, 0x00],
  [0x4d, 0x4d, 0x00, 0x2a],
  [0x49, 0x49, 0x2b, 0x00],
  [0x4d, 0x4d, 0x00, 0x2b],
];

/*
 * STOP: this probe is LOAD-BEARING and ports the local upload path's SVG fallback — `file-type`
 * names SVG bytes `xml`, which is not an admitted asset kind, so without it every SVG is refused
 * on the cloud. It is a bytes probe, never a trust of the client-declared extension; widening it
 * that way needs its own decision.
 */
function sniffSvgHead(head: Uint8Array): boolean {
  const text = new TextDecoder()
    .decode(head.subarray(0, SVG_PROBE_BYTES))
    .replace(/^\uFEFF/, '')
    .trimStart();
  return text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'));
}

function hasTiffSignature(head: Uint8Array): boolean {
  return TIFF_SIGNATURES.some((signature) =>
    signature.every((byte, index) => head[index] === byte),
  );
}

function candidateExt(detectedExt: string | undefined, head: Uint8Array): string | undefined {
  if (detectedExt === undefined && hasTiffSignature(head)) return 'tiff';
  if (detectedExt === undefined || detectedExt === 'xml') {
    return sniffSvgHead(head) ? 'svg' : undefined;
  }
  return SNIFF_EXT_ALIASES.get(detectedExt) ?? detectedExt;
}

type FileTypeDetector = Pick<typeof import('file-type'), 'fileTypeFromBuffer'>;

let fileTypeDetector: Promise<typeof import('file-type')> | undefined;

function loadFileTypeDetector(): Promise<typeof import('file-type')> {
  fileTypeDetector ??= import('file-type').catch((error: unknown) => {
    fileTypeDetector = undefined;
    throw error;
  });
  return fileTypeDetector;
}

export function cloudAssetExtFromSniff(
  detectedExt: string | undefined,
  head: Uint8Array,
): string | undefined {
  const candidate = candidateExt(detectedExt, head);
  return candidate !== undefined && CLOUD_ASSET_EXTENSIONS.has(candidate) ? candidate : undefined;
}

export async function sniffCloudAssetExtWith(
  detector: FileTypeDetector,
  head: Uint8Array,
): Promise<string | undefined> {
  const detected = await detector.fileTypeFromBuffer(head.subarray(0, SNIFF_HEAD_BYTES));
  return cloudAssetExtFromSniff(detected?.ext, head);
}

export function emptyCloudAssetExt(name: string): string | undefined {
  const ext = extensionOf(name);
  return CLOUD_ASSET_EXTENSIONS.has(ext) ? ext : undefined;
}

async function cloudAssetExtForWith(
  detector: FileTypeDetector,
  name: string,
  head: Uint8Array,
): Promise<string | undefined> {
  return head.byteLength === 0 ? emptyCloudAssetExt(name) : sniffCloudAssetExtWith(detector, head);
}

export async function cloudAssetExtFor(
  name: string,
  head: Uint8Array,
): Promise<string | undefined> {
  return cloudAssetExtForWith(await loadFileTypeDetector(), name, head);
}

export const TEXT_KIND_PROBE_BYTES = 8000;

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodesAsUtf8(bytes: Uint8Array, cutAtProbeBoundary: boolean): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cutAtProbeBoundary });
    return true;
  } catch {
    return false;
  }
}

export function isTextKind(bytesFromStart: Uint8Array): boolean {
  const probe = bytesFromStart.subarray(0, TEXT_KIND_PROBE_BYTES);
  if (probe.includes(0)) return false;
  return decodesAsUtf8(probe, probe.byteLength === TEXT_KIND_PROBE_BYTES);
}

export type AssetTextView =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'not-text' };

const LENIENT_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

export function assetTextViewOf(bytes: Uint8Array): AssetTextView {
  if (!isTextKind(bytes)) return { kind: 'not-text' };
  return { kind: 'text', text: LENIENT_UTF8.decode(bytes) };
}

export const ASSET_CLASS_PROBE_BYTES = Math.max(SNIFF_HEAD_BYTES, TEXT_KIND_PROBE_BYTES);

export function emptyAssetClassOf(name: string): string {
  return emptyCloudAssetExt(name) ?? TEXT_ASSET_CLASS;
}

export async function assetClassOfBytesWith(
  detector: FileTypeDetector,
  bytesFromStart: Uint8Array,
): Promise<string> {
  const recognised = await sniffCloudAssetExtWith(detector, bytesFromStart);
  if (recognised !== undefined) return recognised;
  return isTextKind(bytesFromStart) ? TEXT_ASSET_CLASS : GENERIC_ASSET_CLASS;
}

export async function assetClassOfBytes(bytesFromStart: Uint8Array): Promise<string> {
  return assetClassOfBytesWith(await loadFileTypeDetector(), bytesFromStart);
}

export async function cloudAssetClassForWith(
  detector: FileTypeDetector,
  name: string,
  bytesFromStart: Uint8Array,
): Promise<string> {
  return bytesFromStart.byteLength === 0
    ? emptyAssetClassOf(name)
    : assetClassOfBytesWith(detector, bytesFromStart);
}

export async function cloudAssetClassFor(
  name: string,
  bytesFromStart: Uint8Array,
): Promise<string> {
  return bytesFromStart.byteLength === 0
    ? emptyAssetClassOf(name)
    : assetClassOfBytes(bytesFromStart);
}

export function decodeWholeFileUtf8(bytes: Uint8Array): string | undefined {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}
