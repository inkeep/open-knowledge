import { bufferUndeliveredMenuAction } from '@inkeep/openknowledge-core/desktop-bridge';
import { registerBrainScopeReset } from './brain-scope';
import type {
  OkMenuAction,
  OkMenuActionDispatch,
  OkMenuActionOrigin,
} from './desktop-bridge-types';

type Listener = (dispatch: OkMenuActionDispatch) => boolean;

const LAUNCHER_FREE_ORIGIN: OkMenuActionOrigin = Object.freeze({ launcherBorne: false });

const listeners = new Set<Listener>();
// precedent #project-scope-as-one-unit app-wide: which actions this window has mounted a handler for, so a switch never reopens a hold for a later mount.
const handledSinceLoad = new Set<OkMenuAction>();
const heldUntilHandled: OkMenuActionDispatch[] = [];
let replayQueued = false;
let bridgeForwarderUnsubscribe: (() => void) | null = null;

function discardHeldMenuActions(): void {
  heldUntilHandled.length = 0;
  replayQueued = false;
}

registerBrainScopeReset(discardHeldMenuActions);

function ensureBridgeForwarder(): void {
  if (bridgeForwarderUnsubscribe !== null) return;
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  if (bridge == null || typeof bridge.onMenuAction !== 'function') return;
  bridgeForwarderUnsubscribe = bridge.onMenuAction((action, origin) => {
    emitLocalMenuAction(action, origin);
  });
}

function teardownBridgeForwarderIfIdle(): void {
  if (listeners.size === 0 && bridgeForwarderUnsubscribe !== null) {
    bridgeForwarderUnsubscribe();
    bridgeForwarderUnsubscribe = null;
  }
}

function offer(dispatch: OkMenuActionDispatch): boolean {
  let handled = false;
  for (const listener of listeners) {
    try {
      if (listener(dispatch)) handled = true;
    } catch (err) {
      handled = true;
      console.error('[local-menu-action-bus] subscriber threw during dispatch:', err);
    }
  }
  return handled;
}

function replayHeld(): void {
  replayQueued = false;
  for (const dispatch of heldUntilHandled.splice(0)) {
    if (handledSinceLoad.has(dispatch.action)) offer(dispatch);
    else heldUntilHandled.push(dispatch);
  }
}

export function subscribeLocalMenuAction<const A extends OkMenuAction>(
  actions: readonly A[],
  cb: (action: A, origin: OkMenuActionOrigin) => void,
): () => void {
  const declared: readonly OkMenuAction[] = actions;
  const handles = (action: OkMenuAction): action is A => declared.includes(action);
  const listener: Listener = ({ action, origin }) => {
    if (!handles(action)) return false;
    cb(action, origin);
    return true;
  };
  listeners.add(listener);
  for (const action of declared) handledSinceLoad.add(action);
  if (!replayQueued && heldUntilHandled.some(({ action }) => handles(action))) {
    replayQueued = true;
    queueMicrotask(replayHeld);
  }
  ensureBridgeForwarder();
  return () => {
    listeners.delete(listener);
    teardownBridgeForwarderIfIdle();
  };
}

export function emitLocalMenuAction(
  action: OkMenuAction,
  origin: OkMenuActionOrigin = LAUNCHER_FREE_ORIGIN,
): void {
  const dispatch = { action, origin };
  if (offer(dispatch) || handledSinceLoad.has(action)) return;
  bufferUndeliveredMenuAction(heldUntilHandled, dispatch);
}

export function __resetLocalMenuActionBusForTests(): void {
  listeners.clear();
  handledSinceLoad.clear();
  discardHeldMenuActions();
  if (bridgeForwarderUnsubscribe !== null) {
    bridgeForwarderUnsubscribe();
    bridgeForwarderUnsubscribe = null;
  }
}
