import { extname } from 'node:path';
import {
  SANDBOXED_HTML_CSP,
  SANDBOXED_HTML_EXTENSIONS,
} from '@inkeep/openknowledge-core/asset-constants';
import { assetContentTypeForExt } from '@inkeep/openknowledge-core/asset-type';
import {
  namedContentDisposition,
  stripNameForDownload,
} from '@inkeep/openknowledge-core/unsafe-name-characters';

export interface AssetDisposition {
  disposition: 'inline' | 'attachment';
  csp: string | null;
  sandboxedHtml: boolean;
}

export const ATTACHMENT_ONLY_CONTENT_TYPE = 'application/octet-stream';

export const ATTACHMENT_ONLY_DISPOSITION: AssetDisposition = {
  disposition: 'attachment',
  csp: "sandbox; default-src 'none'",
  sandboxedHtml: false,
};

export function classifyAssetDisposition(
  ext: string,
  inlineExtensions: ReadonlySet<string>,
): AssetDisposition {
  const sandboxedHtml = SANDBOXED_HTML_EXTENSIONS.has(ext);
  const disposition = inlineExtensions.has(ext) || sandboxedHtml ? 'inline' : 'attachment';
  const csp =
    ext === 'svg'
      ? "sandbox; default-src 'none'; style-src 'unsafe-inline'"
      : sandboxedHtml
        ? SANDBOXED_HTML_CSP
        : null;
  return { disposition, csp, sandboxedHtml };
}

export function assetContentTypeForPath(path: string): string | null {
  return assetContentTypeForExt(extname(path).slice(1).toLowerCase());
}

export function assetDispositionHeader(
  disposition: AssetDisposition['disposition'],
  relativePath: string,
): string {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return stripNameForDownload(name) === name
    ? disposition
    : namedContentDisposition(disposition, name);
}
