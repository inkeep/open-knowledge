import * as z from 'zod';

export const URL_PATH_SAFE_VERSION_RE = /^[A-Za-z0-9._~-]+$/;

export function isUrlPathSafeVersionId(value: string): boolean {
  return URL_PATH_SAFE_VERSION_RE.test(value);
}

export const VersionIdSchema = z.string().regex(URL_PATH_SAFE_VERSION_RE, {
  error: 'version must be a non-empty, URL-path-safe identifier',
});

export const DOCUMENT_VERSION_RE = /^[^:.]+[.:][0-9]+$/;

export function formatDocumentVersion(epoch: string, seq: number): string {
  return `${epoch}.${seq}`;
}

export function parseDocumentVersion(
  token: string,
): { readonly epoch: string; readonly seq: number } | undefined {
  if (!DOCUMENT_VERSION_RE.test(token)) return undefined;
  const cut = Math.max(token.lastIndexOf('.'), token.lastIndexOf(':'));
  const seq = Number(token.slice(cut + 1));
  return Number.isSafeInteger(seq) ? { epoch: token.slice(0, cut), seq } : undefined;
}
