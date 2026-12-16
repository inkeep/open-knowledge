export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
] as const;

export const ALLOWED_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm', 'video/ogg'] as const;

export const ALLOWED_AUDIO_MIME_TYPES = ['audio/mpeg', 'audio/wav', 'audio/ogg'] as const;

export const ALLOWED_PDF_MIME_TYPES = ['application/pdf'] as const;

export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
]);

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv']);

export const PDF_EXTENSIONS: ReadonlySet<string> = new Set(['pdf']);

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'aac',
  'opus',
]);

export const FILE_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'zip',
  '7z',
  'tar',
  'gz',
  'rar',
  'csv',
  'tsv',
  'rtf',
  'json',
  'yaml',
  'yml',
  'xml',
  'txt',
  'pages',
  'numbers',
  'key',
  'odt',
  'ods',
  'odp',
  'epub',
  'mobi',
]);

export const EXECUTABLE_BLOCKLIST_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe',
  'bat',
  'cmd',
  'ps1',
  'com',
  'msi',
  'vbs',
  'vbe',
  'py',
  'pyw',
  'pyc',
  'pyz',
  'pyzw',
  'js',
  'jse',
  'wsf',
  'wsh',
  'hta',
  'sh',
  'command',
  'tool',
  'dylib',
  'csh',
  'tcsh',
  'ksh',
  'bash',
  'zsh',
  'fish',
  'desktop',
  'kdelnk',
  'action',
  'workflow',
  'html',
  'htm',
  'shtml',
  'shtm',
  'jhtml',
  'xhtml',
  'xht',
  'xhtm',
  'svg',
  'xml',
  'xbl',
  'xsl',
  'xslt',
  'mhtml',
  'mht',
  'webarchive',
  'svgz',
  'dmg',
  'img',
  'iso',
  'iso9660',
  'raw-disk-image',
  'udif',
  'sparseimage',
  'asif',
  'cdr',
  'dvdr',
  'toast',
  'dmgpart',
  'pkg',
  'mpkg',
  'scpt',
  'applescript',
  'terminal',
  'term',
  'prefpane',
  'app',
  'cin',
  'gcx',
  'help',
  'ibplugin',
  'icp',
  'inputplugin',
  'ipg',
  'menu',
  'nib',
  'qtz',
  'service',
  'wflow',
  'shortcut',
  'x11app',
  'webloc',
  'webbookmark',
  'webhistory',
  'inetloc',
  'fileloc',
  'ftploc',
  'afploc',
  'atloc',
  'nslloc',
  'mailloc',
  'newsloc',
  'vncloc',
  'jar',
  'jnlp',
  'class',
  'appimage',
  'snap',
  'flatpak',
  'xdgapp',
  'flatpakref',
  'flatpakrepo',
  'deb',
  'rpm',
  'udeb',
  'spm',
  'msix',
  'appx',
  'ipa',
  'apk',
  'pif',
  'scr',
  'lnk',
  'url',
  'cpl',
  'msc',
  'chm',
  'application',
  'appref-ms',
  'settingcontent-ms',
  'library-ms',
  'search-ms',
  'searchconnector-ms',
  'reg',
  'inf',
  'scf',
  'sct',
  'wsc',
  'msp',
  'mst',
  'shb',
  'shs',
  'vhd',
  'vhdx',
  'appcontent-ms',
  'asx',
  'diagcab',
  'msu',
  'printerexport',
  'psc1',
  'theme',
  'themepack',
  'deskthemepack',
  'webpnp',
  'website',
  'xbap',
  'appinstaller',
  'appxbundle',
  'msixbundle',
  'xll',
  'xla',
  'xlam',
  'ppam',
  'iqy',
  'mad',
  'maf',
  'mag',
  'mam',
  'maq',
  'mar',
  'mas',
  'mau',
  'mav',
  'maw',
  'rdp',
  'm3u',
  'wpl',
  'dqy',
  'ppa',
  'wax',
  'wvx',
  'wmx',
  'm3u8',
]);

export const BINARY_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'exe',
  'com',
  'msi',
  'msp',
  'mst',
  'scr',
  'cpl',
  'pif',
  'dmg',
  'pkg',
  'mpkg',
  'jar',
  'appimage',
  'deb',
  'rpm',
  'msix',
  'appx',
  'ipa',
  'apk',
  'pyc',
  'lnk',
  'chm',
]);

export const ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'apng',
  'heic',
  'heif',
  'tiff',
  'bmp',
  'ico',
  'pdf',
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
  'zip',
  '7z',
  'tar',
  'gz',
  'rar',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
  'epub',
  'mobi',
  'csv',
  'tsv',
  'txt',
  'rtf',
  'json',
  'yaml',
  'yml',
  'xml',
  'toml',
  'lock',
  'gpx',
  'html',
  'htm',
]);

export const SANDBOXED_HTML_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm']);

export const SANDBOXED_HTML_CSP = "sandbox allow-scripts; connect-src 'none'";

export const INLINE_RENDERABLE_EXTENSIONS: ReadonlySet<string> = new Set([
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
  'svg',
  'pdf',
  'mp4',
  'webm',
  'mov',
  'm4v',
  'mkv',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'aac',
  'opus',
  'json',
  'toml',
  'lock',
]);

export type EmitFormat = 'wikiembed' | 'markdown-image';
export type DedupUIMode = 'silent' | 'toast' | 'confirm';

const MIB = 1024 * 1024;

export const CLOUD_UPLOAD_MAX_ASSET_BYTES = 100 * MIB;

export const CLOUD_INTAKE_MAX_ASSET_BYTES = 20 * MIB;

export const CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES = 20 * MIB;

export const CLOUD_UPLOAD_PART_BYTES = 8 * MIB;

export const CLOUD_UPLOAD_MIN_PART_BYTES = 5 * MIB;

export const CLOUD_UPLOAD_MAX_PART_COUNT = 10_000;

export const CLOUD_UPLOAD_MAX_CONCURRENT_PARTS = 2;

export const CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES = 16 * 1024;

export const CLOUD_UPLOAD_CONCURRENT_PARTS_CEILING = 8;

export const CLOUD_UPLOAD_IDLE_EXPIRY_MS = 24 * 60 * 60 * 1000;

export const CLOUD_UPLOAD_MAX_LIFETIME_MS = 6 * 24 * 60 * 60 * 1000;

export const CLOUD_UPLOAD_PART_TOKEN_LIFETIME_MS = 15 * 60 * 1000;

export const CLOUD_UPLOAD_AGENT_HOLD_MS = 2 * CLOUD_UPLOAD_PART_TOKEN_LIFETIME_MS;

export const CLOUD_UPLOAD_OPEN_PER_MEMBER = 64;

export const CLOUD_UPLOAD_OPEN_PER_BRAIN = 512;

export const CLOUD_UPLOAD_OPEN_CAP_RETRY_AFTER_SECONDS = 30;

export const CLOUD_BRAIN_STORAGE_QUOTA = Object.freeze({
  limitBytes: 100_000_000_000,
  warnRatio: 0.8,
});

const SLOWEST_SUPPORTED_UPLINK_BYTES_PER_SECOND = 125_000;

export function cloudUploadHoldSeconds(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / SLOWEST_SUPPORTED_UPLINK_BYTES_PER_SECOND));
}

export const CLOUD_UPLOAD_SLOT_HOLD_SECONDS = cloudUploadHoldSeconds(
  CLOUD_UPLOAD_SINGLE_PART_MAX_BYTES,
);

export const CLOUD_IMPORT_UPLOAD_SLOTS = 4;

export const CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS = CLOUD_IMPORT_UPLOAD_SLOTS - 1;

export const CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES = MIB;

const IMPORT_UPLOAD_HOLD_HEADROOM = 4;

const IMPORT_UPLOAD_MIN_HOLD_SECONDS = 15;

export function cloudImportUploadHoldSeconds(byteLength: number): number {
  const sharedLinkSeconds = cloudUploadHoldSeconds(byteLength * CLOUD_IMPORT_UPLOAD_SLOTS);
  return Math.min(
    CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
    Math.max(IMPORT_UPLOAD_MIN_HOLD_SECONDS, IMPORT_UPLOAD_HOLD_HEADROOM * sharedLinkSeconds),
  );
}

export const BESIDE_DOCUMENT_ATTACHMENT_FOLDER_PATH = './';

export const DEFAULT_EMIT_FORMAT: EmitFormat = 'wikiembed';

export const DEFAULT_DEDUP_UI: DedupUIMode = 'toast';

export const WIKI_EMBED_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'svg',
  'pdf',
  'mp4',
  'webm',
  'mov',
  'm4v',
  'mkv',
  'mp3',
  'wav',
  'ogg',
  'm4a',
  'flac',
  'aac',
  'opus',
  'docx',
  'xlsx',
  'pptx',
  'doc',
  'xls',
  'ppt',
  'zip',
  '7z',
  'tar',
  'gz',
  'rar',
  'csv',
  'tsv',
  'rtf',
  'json',
  'yaml',
  'yml',
  'xml',
  'txt',
  'pages',
  'numbers',
  'key',
  'odt',
  'ods',
  'odp',
  'epub',
  'mobi',
]);

export const INLINE_ASSET_MEDIA_KINDS = [
  'image',
  'video',
  'audio',
  'pdf',
  'text',
  'mermaid',
  'excalidraw',
] as const;

export type InlineAssetMediaKind = (typeof INLINE_ASSET_MEDIA_KINDS)[number];

const SIDEBAR_VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v'] as const;
const SIDEBAR_AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus'] as const;
const SIDEBAR_PDF_EXTENSIONS = ['pdf'] as const;
const SIDEBAR_TEXT_EXTENSIONS = ['json', 'toml', 'lock'] as const;

function assertSubset(
  name: string,
  extensions: readonly string[],
  canonical: ReadonlySet<string>,
): void {
  for (const ext of extensions) {
    if (!canonical.has(ext)) {
      throw new Error(`${name}: ${ext} is not present in canonical upload constants`);
    }
  }
}

assertSubset('SIDEBAR_VIDEO_ASSET_EXTENSIONS', SIDEBAR_VIDEO_EXTENSIONS, VIDEO_EXTENSIONS);
assertSubset('SIDEBAR_AUDIO_ASSET_EXTENSIONS', SIDEBAR_AUDIO_EXTENSIONS, AUDIO_EXTENSIONS);
assertSubset('SIDEBAR_PDF_ASSET_EXTENSIONS', SIDEBAR_PDF_EXTENSIONS, PDF_EXTENSIONS);
assertSubset('FILE_ATTACHMENT_EXTENSIONS', [...FILE_ATTACHMENT_EXTENSIONS], WIKI_EMBED_EXTENSIONS);
assertSubset('WIKI_EMBED_EXTENSIONS', [...WIKI_EMBED_EXTENSIONS], ASSET_EXTENSIONS);
assertSubset(
  'BINARY_EXECUTABLE_EXTENSIONS',
  [...BINARY_EXECUTABLE_EXTENSIONS],
  EXECUTABLE_BLOCKLIST_EXTENSIONS,
);

export const SIDEBAR_VIDEO_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(
  SIDEBAR_VIDEO_EXTENSIONS,
);
export const SIDEBAR_AUDIO_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(
  SIDEBAR_AUDIO_EXTENSIONS,
);
export const SIDEBAR_PDF_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(SIDEBAR_PDF_EXTENSIONS);
export const SIDEBAR_TEXT_ASSET_EXTENSIONS: ReadonlySet<string> = new Set(SIDEBAR_TEXT_EXTENSIONS);
export const SIDEBAR_RENDERABLE_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ...IMAGE_EXTENSIONS,
  ...SIDEBAR_VIDEO_EXTENSIONS,
  ...SIDEBAR_AUDIO_EXTENSIONS,
  ...SIDEBAR_PDF_EXTENSIONS,
  ...SIDEBAR_TEXT_EXTENSIONS,
]);

assertSubset(
  'SIDEBAR_RENDERABLE_ASSET_EXTENSIONS',
  [...SIDEBAR_RENDERABLE_ASSET_EXTENSIONS],
  INLINE_RENDERABLE_EXTENSIONS,
);

export const TEXT_VIEWER_FALLBACK_EXTENSIONS: ReadonlySet<string> = new Set(['base', 'canvas']);

export const MERMAID_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['mmd', 'mermaid']);

export function isMermaidDocFile(path: string): boolean {
  const lastDot = path.lastIndexOf('.');
  if (lastDot < 0) return false;
  return MERMAID_FILE_EXTENSIONS.has(path.slice(lastDot + 1).toLowerCase());
}

export const EXCALIDRAW_FILE_EXTENSIONS: ReadonlySet<string> = new Set(['excalidraw']);

export function isExcalidrawDocFile(path: string): boolean {
  const lastDot = path.lastIndexOf('.');
  if (lastDot < 0) return false;
  return EXCALIDRAW_FILE_EXTENSIONS.has(path.slice(lastDot + 1).toLowerCase());
}

export function isMarkdownDocFile(path: string): boolean {
  return !isMermaidDocFile(path) && !isExcalidrawDocFile(path) && !isEditableTextDocFile(path);
}

export function isTextDocumentName(path: string): boolean {
  if (isMermaidDocFile(path) || isExcalidrawDocFile(path)) return true;
  return isEditableTextDocFile(path) && !path.toLowerCase().endsWith('.svg');
}

export function hasTextDocumentExtension(path: string): boolean {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  return leaf.lastIndexOf('.') > 0 && isTextDocumentName(leaf);
}

export function textFileYieldsToPageSibling(
  path: string,
  pageExists: (pagePath: string) => boolean,
): boolean {
  return (
    isTextDocumentName(path) &&
    SUPPORTED_DOC_EXTENSIONS.some((suffix) => pageExists(`${path}${suffix}`))
  );
}

function markdownSuffixOfPath(path: string): (typeof SUPPORTED_DOC_EXTENSIONS)[number] | undefined {
  const folded = path.toLowerCase();
  return SUPPORTED_DOC_EXTENSIONS.find((candidate) => folded.endsWith(candidate));
}

export function textSiblingOfPage(pagePath: string): string | undefined {
  const suffix = markdownSuffixOfPath(pagePath);
  if (suffix === undefined) return undefined;
  const sibling = pagePath.slice(0, -suffix.length);
  return isTextDocumentName(sibling) ? sibling : undefined;
}

import { CODE_FILE_EXTENSIONS, isEditableTextDocFile } from './code-languages.ts';
import { SUPPORTED_DOC_EXTENSIONS } from './doc-extensions.ts';

export { CODE_FILE_EXTENSIONS };

export const LINKABLE_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  ...ASSET_EXTENSIONS,
  ...TEXT_VIEWER_FALLBACK_EXTENSIONS,
  ...MERMAID_FILE_EXTENSIONS,
  ...EXCALIDRAW_FILE_EXTENSIONS,
]);

export function mediaKindForSidebarAssetExtension(ext: string): InlineAssetMediaKind | null {
  const normalized = ext.toLowerCase().replace(/^\./, '');
  if (IMAGE_EXTENSIONS.has(normalized)) return 'image';
  if (SIDEBAR_VIDEO_ASSET_EXTENSIONS.has(normalized)) return 'video';
  if (SIDEBAR_AUDIO_ASSET_EXTENSIONS.has(normalized)) return 'audio';
  if (SIDEBAR_PDF_ASSET_EXTENSIONS.has(normalized)) return 'pdf';
  if (SIDEBAR_TEXT_ASSET_EXTENSIONS.has(normalized)) return 'text';
  if (TEXT_VIEWER_FALLBACK_EXTENSIONS.has(normalized)) return 'text';
  if (MERMAID_FILE_EXTENSIONS.has(normalized)) return 'mermaid';
  if (EXCALIDRAW_FILE_EXTENSIONS.has(normalized)) return 'excalidraw';
  if (CODE_FILE_EXTENSIONS.has(normalized)) return 'text';
  return null;
}
