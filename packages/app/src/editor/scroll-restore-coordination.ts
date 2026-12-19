import { type BlockAnchor, measureAnchor, measureBlockAnchor } from '@/components/scroll-restore';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { mark } from '@/lib/perf/mark';
import type { EditorModeValue } from './use-editor-mode';

export interface DocScrollState {
  offset: number;
  mode: EditorModeValue;
  fraction: number;
  block?: BlockAnchor;
}

export function scrollFraction(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const max = scrollHeight - clientHeight;
  if (max <= 0) return 0;
  return Math.max(0, Math.min(1, scrollTop / max));
}

export const MAX_TRACKED_DOC_SCROLL = 256;
const docScrollState = new Map<string, DocScrollState>();
let anchorPreservingTopScrolls = new WeakSet<HTMLElement>();

export function setScrollTopPreservingAnchor(container: HTMLElement, target: number): void {
  const previousTop = container.scrollTop;
  container.scrollTop = target;
  const { scrollTop } = container;
  if (scrollTop > 0) {
    anchorPreservingTopScrolls.delete(container);
  } else if (scrollTop === 0 && previousTop !== 0) {
    anchorPreservingTopScrolls.add(container);
  }
}

export function consumeAnchorPreservingTopScroll(container: HTMLElement): boolean {
  return anchorPreservingTopScrolls.delete(container);
}

export function rememberDocScrollState(documentPath: string, state: DocScrollState): void {
  docScrollState.delete(documentPath);
  docScrollState.set(documentPath, state);
  if (docScrollState.size > MAX_TRACKED_DOC_SCROLL) {
    const oldest = docScrollState.keys().next().value;
    if (oldest !== undefined) docScrollState.delete(oldest);
  }
}

export function getDocScrollState(documentPath: string): DocScrollState | undefined {
  return docScrollState.get(documentPath);
}

export function forgetDocScrollState(documentPath: string): void {
  docScrollState.delete(documentPath);
}

export const BODY_ANCHOR_ATTR = 'data-ok-body-anchor';

export function writeLandingResult(params: {
  documentPath: string;
  container: HTMLElement;
  targetScrollTop: number;
  mode: EditorModeValue;
  anchor?: HTMLElement | null;
}): void {
  const anchor =
    params.anchor ?? params.container.querySelector<HTMLElement>(`[${BODY_ANCHOR_ATTR}]`);
  const measurement = measureAnchor(params.container, anchor);
  const anchorPos = measurement.kind === 'measured' ? measurement.contentPos : 0;
  rememberDocScrollState(params.documentPath, {
    offset: params.targetScrollTop - anchorPos,
    mode: params.mode,
    fraction: scrollFraction(
      params.targetScrollTop,
      params.container.scrollHeight,
      params.container.clientHeight,
    ),
    block: params.mode === 'wysiwyg' ? measureBlockAnchor(params.container) : undefined,
  });
}

export type ScrollHolder = 'landing' | 'navigation';

interface SuppressionCounts {
  landing: number;
  navigation: number;
}

const suppressedDocs = new Map<string, SuppressionCounts>();

let registryGeneration = 0;

interface ScrollRestoreSuppressionHandle {
  release(): void;
}

export function acquireScrollRestoreSuppression(
  documentPath: string,
  holder: ScrollHolder,
): ScrollRestoreSuppressionHandle {
  const counts = suppressedDocs.get(documentPath) ?? { landing: 0, navigation: 0 };
  counts[holder] += 1;
  suppressedDocs.set(documentPath, counts);
  const generation = registryGeneration;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      if (generation !== registryGeneration) return;
      const live = suppressedDocs.get(documentPath);
      if (!live) return;
      live[holder] = Math.max(0, live[holder] - 1);
      if (live.landing === 0 && live.navigation === 0) suppressedDocs.delete(documentPath);
    },
  };
}

export function scrollSuppressionHolder(documentPath: string): ScrollHolder | null {
  const counts = suppressedDocs.get(documentPath);
  if (!counts) return null;
  if (counts.landing > 0) return 'landing';
  if (counts.navigation > 0) return 'navigation';
  return null;
}

export function isScrollRestoreSuppressed(documentPath: string): boolean {
  return scrollSuppressionHolder(documentPath) !== null;
}

export interface LandingScrollOwner {
  yieldsToNavigation: boolean;
  yieldsToNewLanding?: true;
  supersede(): void;
}

const landingScrollOwners = new Map<string, Set<LandingScrollOwner>>();

export function registerLandingScrollOwner(
  documentPath: string,
  owner: LandingScrollOwner,
): { release(): void } {
  const owners = landingScrollOwners.get(documentPath) ?? new Set<LandingScrollOwner>();
  owners.add(owner);
  landingScrollOwners.set(documentPath, owners);
  for (const previousOwner of owners) {
    if (previousOwner !== owner && previousOwner.yieldsToNewLanding) previousOwner.supersede();
  }
  return {
    release() {
      const live = landingScrollOwners.get(documentPath);
      if (!live) return;
      live.delete(owner);
      if (live.size === 0) landingScrollOwners.delete(documentPath);
    },
  };
}

const NAVIGATION_OWNERSHIP_MS = 600;

export type NavigationSeam =
  | 'outline'
  | 'deep-link'
  | 'footnote'
  | 'problems-row'
  | 'raw-mdx'
  | 'find-match'
  | 'comment-reveal'
  | 'passage-card'
  | 'collaborator-follow';

const NAVIGATION_DECLINED_MARK = 'ok/scroll-nav/declined';

const markedDeclines = new Map<string, Set<NavigationSeam>>();

export const MAX_TRACKED_DECLINE_DOCS = 32;

function shouldMarkDecline(documentPath: string, seam: NavigationSeam): boolean {
  const marked = markedDeclines.get(documentPath) ?? new Set<NavigationSeam>();
  markedDeclines.delete(documentPath);
  markedDeclines.set(documentPath, marked);
  if (markedDeclines.size > MAX_TRACKED_DECLINE_DOCS) {
    const oldest = markedDeclines.keys().next().value;
    if (oldest !== undefined) markedDeclines.delete(oldest);
  }
  if (marked.has(seam)) return false;
  marked.add(seam);
  return true;
}

const navigationHoldTimers = new Set<ReturnType<typeof setTimeout>>();

function holdScrollerForNavigation(documentPath: string): void {
  const suppression = acquireScrollRestoreSuppression(documentPath, 'navigation');
  const timer = setTimeout(() => {
    navigationHoldTimers.delete(timer);
    suppression.release();
  }, NAVIGATION_OWNERSHIP_MS);
  navigationHoldTimers.add(timer);
}

export function claimScrollerForNavigation(documentPath: string, seam: NavigationSeam): boolean {
  const owners = landingScrollOwners.get(documentPath);
  const superseding = owners ? Array.from(owners) : [];
  for (const owner of superseding) {
    if (!owner.yieldsToNavigation) {
      if (shouldMarkDecline(documentPath, seam)) {
        mark(NAVIGATION_DECLINED_MARK, { documentPath, seam, ownerCount: superseding.length });
      }
      return false;
    }
  }
  markedDeclines.delete(documentPath);
  holdScrollerForNavigation(documentPath);
  for (const owner of superseding) owner.supersede();
  return true;
}

export function runScrollNavigation(
  documentPath: string,
  seam: NavigationSeam,
  scroll: () => void,
): boolean {
  if (!claimScrollerForNavigation(documentPath, seam)) return false;
  scroll();
  return true;
}

function clearScrollRestoreCoordination(): void {
  for (const owners of landingScrollOwners.values()) {
    for (const owner of owners) owner.supersede();
  }
  for (const timer of navigationHoldTimers) clearTimeout(timer);
  navigationHoldTimers.clear();
  markedDeclines.clear();
  docScrollState.clear();
  anchorPreservingTopScrolls = new WeakSet<HTMLElement>();
  suppressedDocs.clear();
  landingScrollOwners.clear();
  registryGeneration += 1;
}

registerBrainScopeReset(clearScrollRestoreCoordination);

export function __resetScrollRestoreCoordination(): void {
  clearScrollRestoreCoordination();
}
