import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { getEditorForDoc } from './active-editor';
import { type FullPageCmEntry, getFullPageCmEntryForDoc } from './full-page-cm-views';
import { type HeldInput, heldKeyInput, replayIntoProseMirror } from './rename-focus-held-input';
import { getEditorView } from './utils/get-editor-view';

export type RenameFocusMode = 'wysiwyg' | 'source' | 'text';

type FocusIdentity = { documentPath: string; mode: RenameFocusMode } | null;
type FocusIntent = {
  generation: number;
  fromDocumentPath: string;
  toDocumentPath: string | null;
  mode: RenameFocusMode | null;
  sourceMode: RenameFocusMode | null;
  reason: 'dom-owner' | 'explicit-ui';
  actionInFlight: boolean;
  sourceSelection: { anchor: number; head: number } | null;
  sourceDom: HTMLElement | null;
  unsubscribeRoute: () => void;
};

let activeIdentity: FocusIdentity = null;
let pending: FocusIntent | null = null;
let nextGeneration = 0;
let lastClaimedMount: object | null = null;
let claimedTarget: HTMLElement | null = null;
let claimedFocus: (() => void) | null = null;
let heldInput: HeldInput[] = [];
let orphanedInput: { documentPath: string; mode: RenameFocusMode; input: HeldInput[] } | null =
  null;
export function getRenameFocusTarget(): string | null {
  return pending?.toDocumentPath ?? null;
}

const CODE_MIRROR_HOST_BY_MODE = { source: 'sourceEditor', text: 'textDocEditor' } as const;

function codeMirrorEntry(
  documentPath: string,
  mode: RenameFocusMode | null,
): FullPageCmEntry | null {
  if (mode !== 'source' && mode !== 'text') return null;
  const entry = getFullPageCmEntryForDoc(documentPath);
  return entry?.host === CODE_MIRROR_HOST_BY_MODE[mode] ? entry : null;
}

function editingDom(documentPath: string, mode: RenameFocusMode | null): HTMLElement | null {
  if (mode !== 'wysiwyg') return codeMirrorEntry(documentPath, mode)?.view.contentDOM ?? null;
  const editor = getEditorForDoc(documentPath);
  return editor ? (getEditorView(editor)?.dom ?? null) : null;
}

function containsFocus(documentPath: string, mode: RenameFocusMode): boolean {
  const active = document.activeElement;
  const dom = editingDom(documentPath, mode);
  return !!dom && !!active && dom.contains(active);
}

function captureSourceSelection(
  documentPath: string,
  mode: RenameFocusMode,
): FocusIntent['sourceSelection'] {
  const selection = codeMirrorEntry(documentPath, mode)?.view.state.selection.main;
  return selection ? { anchor: selection.anchor, head: selection.head } : null;
}

function restoreSourceSelection(intent: FocusIntent, target: HTMLElement): void {
  if (!intent.toDocumentPath || !intent.sourceSelection) return;
  const view = codeMirrorEntry(intent.toDocumentPath, intent.mode)?.view;
  if (!view || view.contentDOM !== target) return;
  const length = view.state.doc.length;
  const { anchor, head } = intent.sourceSelection;
  view.dispatch({
    selection: {
      anchor: Math.max(0, Math.min(anchor, length)),
      head: Math.max(0, Math.min(head, length)),
    },
  });
}

function replayHeldInput(
  documentPath: string,
  mode: RenameFocusMode,
  input: readonly HeldInput[],
): boolean {
  if (mode !== 'wysiwyg') {
    const entry = codeMirrorEntry(documentPath, mode);
    if (!entry?.commands || !entry.view.dom.isConnected) return false;
    entry.commands.replayHeldInput(entry.view, input);
    return true;
  }
  const editor = getEditorForDoc(documentPath);
  const view = editor && !editor.isDestroyed ? getEditorView(editor) : undefined;
  if (!view?.dom.isConnected) return false;
  replayIntoProseMirror(view, input);
  return true;
}

function releaseHeldInput(documentPath: string, mode: RenameFocusMode): void {
  if (heldInput.length === 0) return;
  const input = heldInput;
  heldInput = [];
  if (!replayHeldInput(documentPath, mode, input)) heldInput = [...input, ...heldInput];
}

function settleHeldInput(intent: FocusIntent): void {
  if (heldInput.length === 0 || intent.mode === null) return;
  const input = heldInput;
  heldInput = [];
  if (intent.toDocumentPath && replayHeldInput(intent.toDocumentPath, intent.mode, input)) return;
  if (replayHeldInput(intent.fromDocumentPath, intent.mode, input)) return;
  if (intent.toDocumentPath)
    orphanedInput = { documentPath: intent.toDocumentPath, mode: intent.mode, input };
}

function deliverOrphanedInput(documentPath: string, mode: RenameFocusMode): void {
  if (orphanedInput?.documentPath !== documentPath || orphanedInput.mode !== mode) return;
  const { input } = orphanedInput;
  orphanedInput = null;
  if (!replayHeldInput(documentPath, mode, input)) orphanedInput = { documentPath, mode, input };
}

function holdsInputFor(target: EventTarget | null): boolean {
  if (!pending?.toDocumentPath || pending.actionInFlight || pending.mode === null) return false;
  if (target === document.body || target === document.documentElement) return true;
  return target instanceof Node && !!pending.sourceDom?.contains(target);
}

function isDestinationTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !pending?.toDocumentPath) return false;
  if (claimedTarget?.contains(target)) return true;
  return !!editingDom(pending.toDocumentPath, pending.mode)?.contains(target);
}

function onKeyDown(event: Event): void {
  if (!(event instanceof KeyboardEvent)) return;
  if (holdsInputFor(event.target)) {
    const input = heldKeyInput(event, pending?.mode !== 'wysiwyg');
    if (input) {
      event.preventDefault();
      event.stopImmediatePropagation();
      heldInput.push(input);
      return;
    }
  } else if (
    pending?.toDocumentPath &&
    pending.mode !== null &&
    isDestinationTarget(event.target)
  ) {
    releaseHeldInput(pending.toDocumentPath, pending.mode);
  }
  onNavigationKeyDown(event);
}

function onPaste(event: ClipboardEvent): void {
  if (!holdsInputFor(event.target)) return;
  const text = event.clipboardData?.getData('text/plain');
  if (!text) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  heldInput.push({ kind: 'paste', text });
}

function isEditorTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !pending) return false;
  if (claimedTarget?.contains(target)) return true;
  return [pending.fromDocumentPath, pending.toDocumentPath].some((documentPath) => {
    const dom = documentPath ? editingDom(documentPath, pending?.mode ?? null) : null;
    return !!dom && dom.contains(target);
  });
}

function onFocusIn(event: FocusEvent): void {
  if (event.target === document.body || isEditorTarget(event.target)) return;
  if (
    pending?.actionInFlight &&
    event.target instanceof Element &&
    event.target.matches('file-tree-container')
  ) {
    pending = { ...pending, actionInFlight: false };
    return;
  }
  cancelRenameFocusIntent();
}

function onPointerDown(event: PointerEvent): void {
  if (isEditorTarget(event.target)) return;
  if (
    pending?.toDocumentPath &&
    event.target instanceof HTMLElement &&
    event.target.matches('[data-testid="editor-scroll-container"]') &&
    event.target.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host') ===
      pending.toDocumentPath
  ) {
    return;
  }
  cancelRenameFocusIntent();
}

function onNavigationKeyDown(event: KeyboardEvent): void {
  if (isEditorTarget(event.target)) return;
  if (event.target === document.body && event.key !== 'Tab' && event.key !== 'Escape') return;
  if (
    event.key === 'Tab' ||
    event.key === 'Escape' ||
    event.key.startsWith('Arrow') ||
    event.key === 'Home' ||
    event.key === 'End' ||
    event.key === 'PageUp' ||
    event.key === 'PageDown'
  ) {
    cancelRenameFocusIntent();
  }
}

function onHashChange(): void {
  if (!pending) return;
  const route = parseDocRoute(currentRoute());
  const documentPath =
    route?.kind === 'doc'
      ? route.path
      : route?.kind === 'artifact' || route?.kind === 'skills'
        ? route.documentPath
        : undefined;
  if (documentPath !== pending.fromDocumentPath && documentPath !== pending.toDocumentPath) {
    cancelRenameFocusIntent();
  }
}

function setPending(
  intent: Omit<FocusIntent, 'generation' | 'sourceDom' | 'unsubscribeRoute'>,
): number {
  cancelRenameFocusIntent();
  pending = {
    ...intent,
    sourceDom: editingDom(intent.fromDocumentPath, intent.mode),
    generation: ++nextGeneration,
    unsubscribeRoute: subscribeRoute(onHashChange),
  };
  heldInput = [];
  orphanedInput = null;
  lastClaimedMount = null;
  claimedTarget = null;
  claimedFocus = null;
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('paste', onPaste, true);
  return pending.generation;
}

export function cancelRenameFocusIntent(expectedGeneration?: number | null): void {
  if (expectedGeneration !== undefined && pending?.generation !== expectedGeneration) return;
  const cancelled = pending;
  pending = null;
  lastClaimedMount = null;
  claimedTarget = null;
  claimedFocus = null;
  document.removeEventListener('focusin', onFocusIn, true);
  document.removeEventListener('pointerdown', onPointerDown, true);
  document.removeEventListener('keydown', onKeyDown, true);
  document.removeEventListener('paste', onPaste, true);
  if (!cancelled) return;
  cancelled.unsubscribeRoute();
  settleHeldInput(cancelled);
}

export function publishRenameFocusIdentity(identity: FocusIdentity): void {
  activeIdentity = identity;
  if (!pending || !identity) return;
  const { fromDocumentPath, toDocumentPath, mode, sourceMode } = pending;
  const sourceIdentity = identity.documentPath === fromDocumentPath;
  const expectedMode = sourceIdentity ? sourceMode : mode;
  if (
    (expectedMode !== null && identity.mode !== expectedMode) ||
    (identity.documentPath !== fromDocumentPath && identity.documentPath !== toDocumentPath)
  ) {
    cancelRenameFocusIntent();
    return;
  }
  if (mode === null) {
    pending = {
      ...pending,
      mode: identity.mode,
      sourceMode: identity.mode,
      sourceDom: editingDom(fromDocumentPath, identity.mode),
    };
  } else if (sourceIdentity && sourceMode === null) {
    pending = { ...pending, sourceMode: identity.mode };
  }
}

export function clearRenameFocusIdentity(): void {
  activeIdentity = null;
  cancelRenameFocusIntent();
}

export function beginDomOwnedRenameFocus(
  fromDocumentPath: string,
  toDocumentPath: string,
): number | null {
  if (pending?.reason === 'explicit-ui' && pending.fromDocumentPath === fromDocumentPath) {
    pending = { ...pending, toDocumentPath };
    return pending.generation;
  }
  cancelRenameFocusIntent();
  if (
    activeIdentity?.documentPath !== fromDocumentPath ||
    !containsFocus(fromDocumentPath, activeIdentity.mode)
  ) {
    return null;
  }
  return setPending({
    fromDocumentPath,
    toDocumentPath,
    mode: activeIdentity.mode,
    sourceMode: activeIdentity.mode,
    reason: 'dom-owner',
    actionInFlight: false,
    sourceSelection: captureSourceSelection(fromDocumentPath, activeIdentity.mode),
  });
}

export function isExplicitRenameOf(fromDocumentPath: string): boolean {
  return pending?.reason === 'explicit-ui' && pending.fromDocumentPath === fromDocumentPath;
}

export function beginExplicitRenameFocus(
  fromDocumentPath: string,
  targetMode?: RenameFocusMode,
): number | null {
  cancelRenameFocusIntent();
  if (activeIdentity && activeIdentity.documentPath !== fromDocumentPath) return null;
  const mode = targetMode ?? activeIdentity?.mode ?? null;
  return setPending({
    fromDocumentPath,
    toDocumentPath: null,
    mode,
    sourceMode: activeIdentity?.mode ?? null,
    reason: 'explicit-ui',
    actionInFlight: true,
    sourceSelection:
      targetMode === undefined && mode !== null
        ? captureSourceSelection(fromDocumentPath, mode)
        : null,
  });
}

export function resolveExplicitRenameFocus(
  renamed: readonly RenamedDocMapping[],
  expectedGeneration?: number | null,
): void {
  if (pending?.reason !== 'explicit-ui') return;
  if (expectedGeneration !== undefined && pending.generation !== expectedGeneration) return;
  const target = renamed.find((entry) => entry.fromPath === pending?.fromDocumentPath)?.toPath;
  if (!target) {
    cancelRenameFocusIntent();
    return;
  }
  pending = { ...pending, toDocumentPath: target, actionInFlight: false };
}

export function claimRenameFocus(
  documentPath: string,
  mode: RenameFocusMode,
  eligible: boolean,
  mount: object,
  target: HTMLElement,
  settled: boolean,
  focus: () => void,
): boolean {
  if (target.isConnected) deliverOrphanedInput(documentPath, mode);
  if (
    !eligible ||
    !target.isConnected ||
    !pending ||
    pending.toDocumentPath !== documentPath ||
    pending.mode !== mode ||
    activeIdentity?.documentPath !== documentPath ||
    activeIdentity.mode !== mode
  ) {
    return false;
  }
  if (lastClaimedMount === mount) {
    if (!settled) return false;
    claimedTarget = target;
    claimedFocus = focus;
    const hasFocus = target.contains(document.activeElement);
    if (!hasFocus) focus();
    if (target.contains(document.activeElement)) releaseHeldInput(documentPath, mode);
    return !hasFocus;
  }
  lastClaimedMount = mount;
  claimedTarget = target;
  claimedFocus = focus;
  if (!target.contains(document.activeElement)) restoreSourceSelection(pending, target);
  focus();
  if (target.contains(document.activeElement)) releaseHeldInput(documentPath, mode);
  return true;
}

function isVisibleEditorTarget(target: HTMLElement): boolean {
  for (let element: HTMLElement | null = target; element; element = element.parentElement) {
    if (element.hidden) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

export function finishRenameFocus(mount: object, target: HTMLElement): void {
  const generation = pending?.generation;
  if (!generation || lastClaimedMount !== mount || claimedTarget !== target) return;
  queueMicrotask(() => {
    if (
      pending?.generation !== generation ||
      lastClaimedMount !== mount ||
      claimedTarget !== target ||
      !target.isConnected ||
      !isVisibleEditorTarget(target)
    ) {
      return;
    }
    if (!target.contains(document.activeElement)) claimedFocus?.();
    if (
      !target.contains(document.activeElement) ||
      !pending?.toDocumentPath ||
      pending.mode === null
    ) {
      return;
    }
    releaseHeldInput(pending.toDocumentPath, pending.mode);
    cancelRenameFocusIntent(generation);
  });
}
