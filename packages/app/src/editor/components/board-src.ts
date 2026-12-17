import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';

const BOARD_SRC_PROTOCOLS = new Set(['http:', 'https:', 'file:']);
const BRAIN_ROOT = 'http://brain.invalid/';

function startsAtBrainRoot(src: string): boolean {
  return src.startsWith('/') && !src.startsWith('//');
}

export function boardPathFromSrc(
  src: string,
  base: string = typeof window !== 'undefined' && window.location?.href
    ? window.location.href
    : 'http://localhost/',
): string | null {
  try {
    const baseUrl = new URL(startsAtBrainRoot(src) ? BRAIN_ROOT : base);
    const url = new URL(src, baseUrl);
    if (!BOARD_SRC_PROTOCOLS.has(url.protocol)) return null;
    const sameOrigin =
      url.protocol === 'file:' ? baseUrl.protocol === 'file:' : url.origin === baseUrl.origin;
    if (!sameOrigin) return null;
    const segments = url.pathname
      .split('/')
      .filter((segment) => segment.length > 0)
      .map((segment) => decodeURIComponent(segment));
    if (segments.length === 0) return null;
    const smuggled = segments.some(
      (segment) =>
        segment === '..' ||
        segment === '.' ||
        segment.includes('/') ||
        segment.includes('\\') ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars is the point
        /[\u0000-\u001f]/.test(segment),
    );
    if (smuggled) return null;
    const documentPath = segments.join('/');
    if (!isExcalidrawDocFile(documentPath)) return null;
    return documentPath;
  } catch {
    return null;
  }
}

export function isLiveBoardSrc(src: unknown): boolean {
  return typeof src === 'string' && boardPathFromSrc(src) !== null;
}
