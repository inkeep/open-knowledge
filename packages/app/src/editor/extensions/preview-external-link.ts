export interface ExternalPreviewLink {
  href: string;
  host: string;
  pathPreview: string;
}

function canonicalHost(host: string) {
  return host.toLowerCase().replace(/\.+$/, '');
}

export function parseExternalPreviewLink(
  rawHref: string,
  appHost: string,
  cloudServer?: string,
): ExternalPreviewLink | null {
  if (!/^https?:\/\//i.test(rawHref.trim())) return null;
  try {
    const url = new URL(rawHref);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = canonicalHost(url.hostname);
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host === '[::]' ||
      host === '[::ffff:0:0]' ||
      host === '[::1]' ||
      /^127\.\d+\.\d+\.\d+$/.test(host) ||
      /^\[::ffff:7f[\da-f]{2}:/.test(host) ||
      host === canonicalHost(appHost) ||
      (cloudServer && host === canonicalHost(new URL(cloudServer).hostname))
    )
      return null;
    return {
      href: url.href,
      host: url.hostname,
      pathPreview: url.pathname === '/' ? '' : url.pathname,
    };
  } catch {
    return null;
  }
}

export const PREVIEW_LINK_DWELL_MS = 500;

export function canPressPreviewLink(visibleSince: number | null, pressedAt: number) {
  return visibleSince !== null && pressedAt - visibleSince >= PREVIEW_LINK_DWELL_MS;
}
