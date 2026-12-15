import { registerBrainScopeReset } from './brain-scope';

export interface ArrivalSelection {
  readonly anchor: number;
  readonly head: number;
}

export interface ArrivalClaim {
  readonly selection: ArrivalSelection | null;
}

interface ArrivalRequest {
  readonly brainPath: string | null;
  readonly docName: string | null;
  readonly selection: ArrivalSelection | null;
}

// precedent #project-scope-as-one-unit app-wide: the page a Brain creation lands on, asked for before the switch into that Brain, or a new file asked for before its tab opens, and claimed once its editor mounts there.
let requested: ArrivalRequest | null = null;
const movedPages = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeArrivalEditorFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(() => {
  movedPages.clear();
});

export function requestArrivalEditorFocus(brainPath: string | null, docName: string | null): void {
  requested = { brainPath, docName, selection: null };
  notify();
}

export function nameArrivalPage(brainPath: string | null, docName: string): void {
  if (requested?.brainPath === brainPath && requested.docName === null)
    requested = { brainPath, docName, selection: null };
}

export function withdrawArrivalEditorFocus(brainPath: string | null): void {
  if (requested?.brainPath === brainPath) requested = null;
}

export function arrivalSelectionFor(
  brainPath: string | null,
  docName: string,
): ArrivalSelection | null {
  return requested?.brainPath === brainPath && requested.docName === docName
    ? requested.selection
    : null;
}

export function claimArrivalEditorFocus(
  brainPath: string | null,
  docName: string,
): ArrivalClaim | null {
  if (requested === null || requested.brainPath !== brainPath || requested.docName !== docName)
    return null;
  const claim = { selection: requested.selection };
  requested = null;
  return claim;
}

export function moveArrivalEditorFocus(
  brainPath: string | null,
  fromDocName: string,
  toDocName: string,
  fromEditorShown: boolean,
): void {
  if (fromEditorShown) movedPages.set(fromDocName, toDocName);
  else movedPages.delete(fromDocName);
  if (requested?.brainPath === brainPath && requested.docName === fromDocName) {
    requested = { ...requested, docName: toDocName };
    notify();
  }
}

export function isMovingArrivalPage(docName: string): boolean {
  return movedPages.has(docName);
}

export function handFocusToMovedPage(
  brainPath: string | null,
  docName: string,
  selection: ArrivalSelection | null,
): void {
  const toDocName = movedPages.get(docName);
  if (toDocName === undefined) return;
  movedPages.delete(docName);
  if (selection === null) return;
  requested = { brainPath, docName: toDocName, selection };
  notify();
}

export function forgetMovedArrivalPage(docName: string): void {
  movedPages.delete(docName);
}
