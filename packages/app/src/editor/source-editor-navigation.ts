import * as Y from 'yjs';
import type { OutlineNavDetail } from '@/components/OutlinePanel';
import type { RawMdxNavDetail } from '@/editor/extensions/raw-mdx-nav-event';
import type { LintNavDetail } from '@/editor/lint-nav';
import type { EditorModeValue } from '@/editor/use-editor-mode';
import type { BlockAnchor } from './mode-switch-position-resolver';

export interface NavigationPin {
  start: Y.RelativePosition;
  end: Y.RelativePosition;
}

export interface SelectionOffsetNavigation {
  kind: 'selection-offset';
  intent?: 'toggle' | 'jump';
  anchor: BlockAnchor;
  pin?: NavigationPin;
}

type PendingSourceNavigation =
  | { kind: 'focus' }
  | { kind: 'outline'; detail: OutlineNavDetail }
  | { kind: 'raw-mdx'; detail: RawMdxNavDetail }
  | { kind: 'lint'; detail: LintNavDetail }
  | SelectionOffsetNavigation;

type PendingWysiwygNavigation = SelectionOffsetNavigation;

const PENDING_NAVIGATION_TTL_MS = 30_000;

interface PendingNavigationEntry<T> {
  navigation: T;
  rememberedAt: number;
}

interface PendingNavigationStore<T> {
  remember(documentPath: string, navigation: T): void;
  peek(documentPath: string): T | null;
  consume(documentPath: string): T | null;
  clear(documentPath: string): void;
  clearForTest(): void;
}

function createPendingNavigationStore<T>(): PendingNavigationStore<T> {
  const entries = new Map<string, PendingNavigationEntry<T>>();
  const live = (entry: PendingNavigationEntry<T> | undefined): T | null => {
    if (!entry) return null;
    return Date.now() - entry.rememberedAt > PENDING_NAVIGATION_TTL_MS ? null : entry.navigation;
  };
  return {
    remember(documentPath, navigation) {
      entries.set(documentPath, { navigation, rememberedAt: Date.now() });
    },
    peek(documentPath) {
      return live(entries.get(documentPath));
    },
    consume(documentPath) {
      const entry = entries.get(documentPath);
      entries.delete(documentPath);
      return live(entry);
    },
    clear(documentPath) {
      entries.delete(documentPath);
    },
    clearForTest() {
      entries.clear();
    },
  };
}

const sourceNavigations = createPendingNavigationStore<PendingSourceNavigation>();
const wysiwygNavigations = createPendingNavigationStore<PendingWysiwygNavigation>();

export const rememberPendingSourceNavigation = sourceNavigations.remember;
export const peekPendingSourceNavigation = sourceNavigations.peek;
export const consumePendingSourceNavigation = sourceNavigations.consume;
export const clearPendingSourceNavigation = sourceNavigations.clear;
export const clearPendingSourceNavigationsForTest = sourceNavigations.clearForTest;

export const rememberPendingWysiwygNavigation = wysiwygNavigations.remember;
export const peekPendingWysiwygNavigation = wysiwygNavigations.peek;
export const consumePendingWysiwygNavigation = wysiwygNavigations.consume;
export const clearPendingWysiwygNavigation = wysiwygNavigations.clear;
export const clearPendingWysiwygNavigationsForTest = wysiwygNavigations.clearForTest;

export function clearPendingNavigationForExitedMode(
  documentPath: string,
  exitedMode: EditorModeValue,
): void {
  if (exitedMode === 'source') {
    clearPendingSourceNavigation(documentPath);
  } else {
    clearPendingWysiwygNavigation(documentPath);
  }
}

export function createNavigationPin(
  ytext: Y.Text,
  blockStart: number,
  blockEnd: number,
): NavigationPin {
  return {
    start: Y.createRelativePositionFromTypeIndex(ytext, blockStart),
    end: Y.createRelativePositionFromTypeIndex(ytext, blockEnd),
  };
}

export function resolveNavigationPin(pin: NavigationPin, ydoc: Y.Doc): number | null {
  const start = Y.createAbsolutePositionFromRelativePosition(pin.start, ydoc);
  const end = Y.createAbsolutePositionFromRelativePosition(pin.end, ydoc);
  if (start === null || end === null) return null;
  if (end.index <= start.index) return null;
  return start.index;
}
