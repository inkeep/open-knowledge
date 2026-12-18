interface FrameFocusGuardOptions {
  pressPort: () => MessagePort | null;
  isEngaged: () => boolean;
  onEngage: () => void;
  onLeave: () => void;
  onTakeover: (previousFocus: HTMLElement | null) => void;
}

const PREVIEW_HOST_ATTRIBUTE = 'data-preview-host';

function focusOwnerOutside(doc: Document): HTMLElement | null {
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement)) return null;
  if (active === doc.body || active instanceof HTMLIFrameElement) return null;
  return active;
}

export function guardFrameFocus(
  frame: HTMLIFrameElement,
  { pressPort, isEngaged, onEngage, onLeave, onTakeover }: FrameFocusGuardOptions,
): () => void {
  const doc = frame.ownerDocument;
  const win = doc.defaultView;
  const host = frame.closest<HTMLElement>(`[${PREVIEW_HOST_ATTRIBUTE}]`) ?? frame.parentElement;
  let lastOutside = performance.now();
  let lastOwner = focusOwnerOutside(doc);
  let pendingReclaim: ReturnType<typeof setTimeout> | undefined;
  let checking: MessagePort | null = null;

  const cancelCheck = () => {
    clearTimeout(pendingReclaim);
    pendingReclaim = undefined;
    if (checking) checking.onmessage = null;
    checking = null;
  };

  const decide = (timestamp: unknown) => {
    cancelCheck();
    if (isEngaged() || doc.activeElement !== frame) return;
    const now = performance.now();
    const pressedAt =
      typeof timestamp === 'number' && Number.isFinite(timestamp)
        ? Math.min(now, timestamp - performance.timeOrigin)
        : -Infinity;
    if (pressedAt > lastOutside && now - pressedAt < 300) onEngage();
    else onTakeover(lastOwner);
  };

  const reclaimNow = () => {
    pendingReclaim = undefined;
    if (isEngaged() || doc.activeElement !== frame) return;
    checking = pressPort();
    if (!checking) return decide(null);
    checking.onmessage = (event) => decide(event.data);
    pendingReclaim = setTimeout(() => decide(null), 100);
    checking.postMessage(null);
  };

  const reclaim = () => {
    if (pendingReclaim === undefined) pendingReclaim = setTimeout(reclaimNow, 0);
  };

  const onFocusIn = (event: FocusEvent) => {
    if (event.target === frame) {
      reclaim();
      return;
    }
    const owner = focusOwnerOutside(doc);
    if (owner && owner !== frame.parentElement) lastOwner = owner;
    cancelCheck();
    lastOutside = performance.now();
    onLeave();
  };

  const onWindowFocus = () => {
    if (doc.activeElement === doc.body) lastOwner = null;
    reclaim();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.target instanceof Node && host?.contains(event.target)) return;
    lastOutside = performance.now();
    if (!isEngaged()) return;
    onLeave();
    if (doc.activeElement === frame) frame.blur();
    if (doc.activeElement === frame) frame.parentElement?.focus({ preventScroll: true });
  };

  frame.addEventListener('focus', reclaim);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('focusout', reclaim, true);
  doc.addEventListener('pointerdown', onPointerDown, true);
  win?.addEventListener('blur', reclaim);
  win?.addEventListener('focus', onWindowFocus);
  return () => {
    cancelCheck();
    frame.removeEventListener('focus', reclaim);
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('focusout', reclaim, true);
    doc.removeEventListener('pointerdown', onPointerDown, true);
    win?.removeEventListener('blur', reclaim);
    win?.removeEventListener('focus', onWindowFocus);
  };
}
