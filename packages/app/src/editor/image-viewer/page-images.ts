import type { HTMLAttributeReferrerPolicy } from 'react';

export type PageIntent = 'previous' | 'next' | 'first' | 'last';

type CrossOrigin = 'anonymous' | 'use-credentials';

export interface ViewerImage {
  readonly element: HTMLImageElement;
  readonly src: string;
  readonly alt: string;
  readonly caption: string;
  readonly name: string;
  readonly authoredSrc: string | null;
  readonly assetPath: string | null;
  readonly crossOrigin: CrossOrigin | undefined;
  readonly referrerPolicy: HTMLAttributeReferrerPolicy | undefined;
}

export interface PageImages {
  readonly images: readonly ViewerImage[];
  readonly index: number;
}

interface ViewerImageSource {
  readonly name: string;
  readonly authoredSrc: string | undefined;
  readonly assetPath: string | null;
  readonly caption?: string | undefined;
}

export function viewerImageAttributes(source: ViewerImageSource): Record<string, string> {
  const attributes: Record<string, string> = {
    'data-image-viewer': '',
    'data-image-viewer-name': source.name,
  };
  if (source.authoredSrc !== undefined) attributes['data-image-viewer-src'] = source.authoredSrc;
  if (source.assetPath !== null) attributes['data-image-viewer-path'] = source.assetPath;
  if (source.caption !== undefined) attributes['data-image-viewer-caption'] = source.caption;
  return attributes;
}

function pageRoot(image: HTMLImageElement): Element | null {
  let root: Element | null = null;
  let at = image.closest('.ProseMirror');
  while (at !== null) {
    root = at;
    at = at.parentElement?.closest('.ProseMirror') ?? null;
  }
  return root;
}

function sourceOf(image: HTMLImageElement): string {
  return image.currentSrc || image.src;
}

const REFERRER_POLICIES: readonly HTMLAttributeReferrerPolicy[] = [
  '',
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
  'unsafe-url',
];
const KNOWN_REFERRER_POLICIES: readonly string[] = REFERRER_POLICIES;

function isReferrerPolicy(value: string): value is HTMLAttributeReferrerPolicy {
  return KNOWN_REFERRER_POLICIES.includes(value);
}

function referrerPolicyOf(image: HTMLImageElement): HTMLAttributeReferrerPolicy | undefined {
  if (image.getAttribute('referrerpolicy') === null) return undefined;
  const policy = image.referrerPolicy;
  return isReferrerPolicy(policy) ? policy : undefined;
}

function crossOriginOf(image: HTMLImageElement): CrossOrigin | undefined {
  const mode: string | null = image.crossOrigin;
  return mode === 'anonymous' || mode === 'use-credentials' ? mode : undefined;
}

function viewerImage(image: HTMLImageElement): ViewerImage {
  return {
    element: image,
    src: sourceOf(image),
    alt: image.alt,
    caption: image.dataset.imageViewerCaption ?? (image.alt || image.title),
    name: image.dataset.imageViewerName ?? '',
    authoredSrc: image.dataset.imageViewerSrc ?? null,
    assetPath: image.dataset.imageViewerPath ?? null,
    crossOrigin: crossOriginOf(image),
    referrerPolicy: referrerPolicyOf(image),
  };
}

function shownInPage(image: HTMLImageElement): boolean {
  return image.isConnected && !image.hidden && image.checkVisibility() && sourceOf(image) !== '';
}

export function collectPageImages(opened: HTMLImageElement): PageImages {
  const root = pageRoot(opened);
  const candidates =
    root === null
      ? []
      : Array.from(root.querySelectorAll<HTMLImageElement>('img[data-image-viewer]'));
  const shown = candidates.filter((image) => image === opened || shownInPage(image));
  const index = shown.indexOf(opened);
  if (index === -1) return { images: [viewerImage(opened)], index: 0 };
  return { images: shown.map(viewerImage), index };
}

export function pageFrom(previous: PageImages, intent: PageIntent): PageImages {
  const current = previous.images[previous.index];
  const fresh =
    current !== undefined && shownInPage(current.element)
      ? collectPageImages(current.element)
      : previous;
  const last = fresh.images.length - 1;
  const index =
    intent === 'first'
      ? 0
      : intent === 'last'
        ? last
        : intent === 'next'
          ? Math.min(fresh.index + 1, last)
          : Math.max(fresh.index - 1, 0);
  return { images: fresh.images, index };
}
