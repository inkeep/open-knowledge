import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { getEditorForDoc } from './active-editor';
import { type FullPageCmEntry, getFullPageCmEntryForDoc } from './full-page-cm-views';
import { type HeldInput, heldKeyInput, replayIntoProseMirror } from './rename-focus-held-input';
import { getEditorView } from './utils/get-editor-view';

export type RenameFocusMode = 'wysiwyg' | 'source' | 'text';

type FocusIdentity = { docName: string; mode: RenameFocusMode } | null;
type FocusIntent = {
  generation: number;
  fromDocName: string;
  toDocName: string | null;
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
let orphanedInput: { docName: string; mode: RenameFocusMode; input: HeldInput[] } | null = null;
export function getRenameFocusTarget(): string | null {
  return pending?.toDocName ?? null;
}

const CODE_MIRROR_HOST_BY_MODE = { source: 'sourceEditor', text: 'textDocEditor' } as const;

function codeMirrorEntry(docName: string, mode: RenameFocusMode | null): FullPageCmEntry | null {
  if (mode !== 'source' && mode !== 'text') return null;
  const entry = getFullPageCmEntryForDoc(docName);
  return entry?.host === CODE_MIRROR_HOST_BY_MODE[mode] ? entry : null;
}

function editingDom(docName: string, mode: RenameFocusMode | null): HTMLElement | null {
  if (mode !== 'wysiwyg') return codeMirrorEntry(docName, mode)?.view.contentDOM ?? null;
  const editor = getEditorForDoc(docName);
  return editor ? (getEditorView(editor)?.dom ?? null) : null;
}

function containsFocus(docName: string, mode: RenameFocusMode): boolean {
  const active = document.activeElement;
  const dom = editingDom(docName, mode);
  return !!dom && !!active && dom.contains(active);
}

function captureSourceSelection(
  docName: string,
  mode: RenameFocusMode,
): FocusIntent['sourceSelection'] {
  const selection = codeMirrorEntry(docName, mode)?.view.state.selection.main;
  return selection ? { anchor: selection.anchor, head: selection.head } : null;
}

function restoreSourceSelection(intent: FocusIntent, target: HTMLElement): void {
  if (!intent.toDocName || !intent.sourceSelection) return;
  const view = codeMirrorEntry(intent.toDocName, intent.mode)?.view;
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
  docName: string,
  mode: RenameFocusMode,
  input: readonly HeldInput[],
): boolean {
  if (mode !== 'wysiwyg') {
    const entry = codeMirrorEntry(docName, mode);
    if (!entry?.commands || !entry.view.dom.isConnected) return false;
    entry.commands.replayHeldInput(entry.view, input);
    return true;
  }
  const editor = getEditorForDoc(docName);
  const view = editor && !editor.isDestroyed ? getEditorView(editor) : undefined;
  if (!view?.dom.isConnected) return false;
  replayIntoProseMirror(view, input);
  return true;
}

function releaseHeldInput(docName: string, mode: RenameFocusMode): void {
  if (heldInput.length === 0) return;
  const input = heldInput;
  heldInput = [];
  if (!replayHeldInput(docName, mode, input)) heldInput = [...input, ...heldInput];
}

function settleHeldInput(intent: FocusIntent): void {
  if (heldInput.length === 0 || intent.mode === null) return;
  const input = heldInput;
  heldInput = [];
  if (intent.toDocName && replayHeldInput(intent.toDocName, intent.mode, input)) return;
  if (replayHeldInput(intent.fromDocName, intent.mode, input)) return;
  if (intent.toDocName) orphanedInput = { docName: intent.toDocName, mode: intent.mode, input };
}

function deliverOrphanedInput(docName: string, mode: RenameFocusMode): void {
  if (orphanedInput?.docName !== docName || orphanedInput.mode !== mode) return;
  const { input } = orphanedInput;
  orphanedInput = null;
  if (!replayHeldInput(docName, mode, input)) orphanedInput = { docName, mode, input };
}

function holdsInputFor(target: EventTarget | null): boolean {
  if (!pending?.toDocName || pending.actionInFlight || pending.mode === null) return false;
  if (target === document.body || target === document.documentElement) return true;
  return target instanceof Node && !!pending.sourceDom?.contains(target);
}

function isDestinationTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !pending?.toDocName) return false;
  if (claimedTarget?.contains(target)) return true;
  return !!editingDom(pending.toDocName, pending.mode)?.contains(target);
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
  } else if (pending?.toDocName && pending.mode !== null && isDestinationTarget(event.target)) {
    releaseHeldInput(pending.toDocName, pending.mode);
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
  return [pending.fromDocName, pending.toDocName].some((docName) => {
    const dom = docName ? editingDom(docName, pending?.mode ?? null) : null;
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
    pending?.toDocName &&
    event.target instanceof HTMLElement &&
    event.target.matches('[data-testid="editor-scroll-container"]') &&
    event.target.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host') ===
      pending.toDocName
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
  const docName =
    route?.kind === 'doc'
      ? route.path
      : route?.kind === 'artifact' || route?.kind === 'skills'
        ? route.docName
        : undefined;
  if (docName !== pending.fromDocName && docName !== pending.toDocName) {
    cancelRenameFocusIntent();
  }
}

function setPending(
  intent: Omit<FocusIntent, 'generation' | 'sourceDom' | 'unsubscribeRoute'>,
): number {
  cancelRenameFocusIntent();
  pending = {
    ...intent,
    sourceDom: editingDom(intent.fromDocName, intent.mode),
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
  const { fromDocName, toDocName, mode, sourceMode } = pending;
  const sourceIdentity = identity.docName === fromDocName;
  const expectedMode = sourceIdentity ? sourceMode : mode;
  if (
    (expectedMode !== null && identity.mode !== expectedMode) ||
    (identity.docName !== fromDocName && identity.docName !== toDocName)
  ) {
    cancelRenameFocusIntent();
    return;
  }
  if (mode === null) {
    pending = {
      ...pending,
      mode: identity.mode,
      sourceMode: identity.mode,
      sourceDom: editingDom(fromDocName, identity.mode),
    };
  } else if (sourceIdentity && sourceMode === null) {
    pending = { ...pending, sourceMode: identity.mode };
  }
}

export function clearRenameFocusIdentity(): void {
  activeIdentity = null;
  cancelRenameFocusIntent();
}

export function beginDomOwnedRenameFocus(fromDocName: string, toDocName: string): number | null {
  if (pending?.reason === 'explicit-ui' && pending.fromDocName === fromDocName) {
    pending = { ...pending, toDocName };
    return pending.generation;
  }
  cancelRenameFocusIntent();
  if (activeIdentity?.docName !== fromDocName || !containsFocus(fromDocName, activeIdentity.mode)) {
    return null;
  }
  return setPending({
    fromDocName,
    toDocName,
    mode: activeIdentity.mode,
    sourceMode: activeIdentity.mode,
    reason: 'dom-owner',
    actionInFlight: false,
    sourceSelection: captureSourceSelection(fromDocName, activeIdentity.mode),
  });
}

export function isExplicitRenameOf(fromDocName: string): boolean {
  return pending?.reason === 'explicit-ui' && pending.fromDocName === fromDocName;
}

export function beginExplicitRenameFocus(
  fromDocName: string,
  targetMode?: RenameFocusMode,
): number | null {
  cancelRenameFocusIntent();
  if (activeIdentity && activeIdentity.docName !== fromDocName) return null;
  const mode = targetMode ?? activeIdentity?.mode ?? null;
  return setPending({
    fromDocName,
    toDocName: null,
    mode,
    sourceMode: activeIdentity?.mode ?? null,
    reason: 'explicit-ui',
    actionInFlight: true,
    sourceSelection:
      targetMode === undefined && mode !== null ? captureSourceSelection(fromDocName, mode) : null,
  });
}

export function resolveExplicitRenameFocus(
  renamed: readonly RenamedDocMapping[],
  expectedGeneration?: number | null,
): void {
  if (pending?.reason !== 'explicit-ui') return;
  if (expectedGeneration !== undefined && pending.generation !== expectedGeneration) return;
  const target = renamed.find((entry) => entry.fromPath === pending?.fromDocName)?.toPath;
  if (!target) {
    cancelRenameFocusIntent();
    return;
  }
  pending = { ...pending, toDocName: target, actionInFlight: false };
}

export function claimRenameFocus(
  docName: string,
  mode: RenameFocusMode,
  eligible: boolean,
  mount: object,
  target: HTMLElement,
  settled: boolean,
  focus: () => void,
): boolean {
  if (target.isConnected) deliverOrphanedInput(docName, mode);
  if (
    !eligible ||
    !target.isConnected ||
    !pending ||
    pending.toDocName !== docName ||
    pending.mode !== mode ||
    activeIdentity?.docName !== docName ||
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
    if (target.contains(document.activeElement)) releaseHeldInput(docName, mode);
    return !hasFocus;
  }
  lastClaimedMount = mount;
  claimedTarget = target;
  claimedFocus = focus;
  if (!target.contains(document.activeElement)) restoreSourceSelection(pending, target);
  focus();
  if (target.contains(document.activeElement)) releaseHeldInput(docName, mode);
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
    if (!target.contains(document.activeElement) || !pending?.toDocName || pending.mode === null) {
      return;
    }
    releaseHeldInput(pending.toDocName, pending.mode);
    cancelRenameFocusIntent(generation);
  });
}
