import { isAllowedLinkUri } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { detectGfmLinkToken, splitUrl } from '../gfm-link-detector.ts';

const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function loneToken(raw: string): string | null {
  const token = raw.trim();
  if (!token || /\s/.test(token)) return null;
  return token;
}

export function detectLoneGfmUrl(raw: string): string | null {
  const token = loneToken(raw);
  if (!token) return null;
  return detectGfmLinkToken(token) ? token : null;
}

export function detectLoneTrustedUrl(raw: string): string | null {
  const token = loneToken(raw);
  if (!token) return null;

  if (EXPLICIT_SCHEME.test(token)) {
    return isAllowedLinkUri(token) ? token : null;
  }

  const gfm = detectGfmLinkToken(token);
  if (gfm && gfm.text === token && gfm.href.startsWith('mailto:')) {
    return gfm.href;
  }

  const host = token.split(/[/?#]/, 1)[0] ?? '';
  if (host.includes('@')) return null;
  if (!host.includes('.') || host.startsWith('.') || host.endsWith('.')) return null;

  const href = `https://${token}`;
  return isAllowedLinkUri(href) ? href : null;
}

export function detectCopiedLinkHref(plain: string, html: string): string | null {
  const token = loneToken(plain);
  if (!token || !html) return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (doc.body.textContent?.trim() !== token) return null;
  const anchors = doc.body.querySelectorAll('a[href]');
  const anchor = anchors.length === 1 ? anchors[0] : undefined;
  const href = anchor?.getAttribute('href');
  if (!anchor || !href || !isAllowedLinkUri(href)) return null;
  const label = anchor.textContent?.trim() ?? '';
  if (!labelCoversToken(label, token)) return null;
  return labelSpellsHref(label, href) ? href : null;
}

function labelCoversToken(label: string, token: string): boolean {
  const [linked] = splitUrl(token);
  return token.startsWith(label) && label.length >= linked.length;
}

function labelSpellsHref(label: string, href: string): boolean {
  if (!label || !URL.canParse(href)) return false;
  const target = new URL(href);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  const spelled = EXPLICIT_SCHEME.test(label) ? label : `${target.protocol}//${label}`;
  return URL.canParse(spelled) && new URL(spelled).href === target.href;
}

export function detectClipboardPrefillUrl(raw: string): string | null {
  const token = loneToken(raw);
  if (!token) return null;
  if (!EXPLICIT_SCHEME.test(token)) return null;
  return isAllowedLinkUri(token) ? token : null;
}
