import type { SelectionSnapshot } from '@/editor/selection-context';
import type { PassageNote } from '@/lib/acp/passage-attachment';

const ASK_AI_ABOUT_SELECTION_EVENT = 'openknowledge:ask-ai-about-selection';
const ASK_AI_BOX_EVENT = 'openknowledge:ask-ai-box';

export interface AskAiAboutSelectionRequest {
  readonly snapshot: SelectionSnapshot;
  readonly note?: PassageNote;
  readonly submit?: boolean;
}

export function requestAskAiAboutSelection(
  request: AskAiAboutSelectionRequest,
  target: Pick<Window, 'dispatchEvent'> | EventTarget = typeof window === 'undefined'
    ? new EventTarget()
    : window,
): void {
  target.dispatchEvent(
    new CustomEvent<AskAiAboutSelectionRequest>(ASK_AI_ABOUT_SELECTION_EVENT, { detail: request }),
  );
}

export function subscribeToAskAiAboutSelection(
  onRequest: (request: AskAiAboutSelectionRequest) => void,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = typeof window ===
  'undefined'
    ? new EventTarget()
    : window,
): () => void {
  const listener = (event: Event) => {
    if (event instanceof CustomEvent) onRequest(event.detail as AskAiAboutSelectionRequest);
  };
  target.addEventListener(ASK_AI_ABOUT_SELECTION_EVENT, listener);
  return () => target.removeEventListener(ASK_AI_ABOUT_SELECTION_EVENT, listener);
}

export function requestAskAiBox(
  target: Pick<Window, 'dispatchEvent'> | EventTarget = typeof window === 'undefined'
    ? new EventTarget()
    : window,
): boolean {
  return !target.dispatchEvent(new CustomEvent(ASK_AI_BOX_EVENT, { cancelable: true }));
}

export function subscribeToAskAiBoxRequests(
  onRequest: () => boolean,
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | EventTarget = typeof window ===
  'undefined'
    ? new EventTarget()
    : window,
): () => void {
  const listener = (event: Event) => {
    if (onRequest()) event.preventDefault();
  };
  target.addEventListener(ASK_AI_BOX_EVENT, listener);
  return () => target.removeEventListener(ASK_AI_BOX_EVENT, listener);
}
