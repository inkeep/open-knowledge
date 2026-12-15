import type { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { Awareness } from 'y-protocols/awareness';
import { isWatcherAwarenessState } from './types/awareness.ts';

const COLLAB_PING_FRAME = 'ok-ping';
export const LIVENESS_TICK_MS = 5_000;
export const LIVENESS_IDLE_MS = 15_000;

const WEBSOCKET_OPEN = 1;
export const MESSAGE_TOO_BIG_CLOSE_CODE = 1009;

export type CollabLivenessMode = 'ping';

export interface LivenessTicker {
  start(onTick: () => void): void;
  stop(): void;
}

type IdleProbe = (provider: HocuspocusProvider, at: number) => void;

export interface CollaborationLivenessOptions {
  now?: () => number;
  onUnansweredPing?: () => void;
  fallbackProbe?: IdleProbe;
}

function hasUser(state: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const user = state?.user;
  return typeof user === 'object' && user !== null;
}

function isRemoteAudience(awareness: Awareness, clientID: number): boolean {
  if (clientID === awareness.clientID) return false;
  const state = awareness.getStates().get(clientID);
  return hasUser(state) || (hasUser(awareness.getLocalState()) && isWatcherAwarenessState(state));
}

function hasAudience(awareness: Awareness): boolean {
  for (const clientID of awareness.getStates().keys()) {
    if (isRemoteAudience(awareness, clientID)) return true;
  }
  return false;
}

function holdLoneRenewal(awareness: Awareness | null, at: number): void {
  if (awareness === null || awareness.getLocalState() === null || hasAudience(awareness)) return;
  const meta = awareness.meta.get(awareness.clientID);
  if (meta !== undefined) awareness.meta.set(awareness.clientID, { ...meta, lastUpdated: at });
}

export class CollaborationLiveness {
  private mode: CollabLivenessMode | null = null;
  private refused = false;
  private ticking = false;
  private readonly fallbackProbe: IdleProbe | undefined;
  private readonly ticker: LivenessTicker;
  private readonly now: () => number;
  private readonly onUnansweredPing: () => void;
  private readonly tracked = new Map<HocuspocusProvider, () => void>();
  private readonly pingedAt = new WeakMap<HocuspocusProviderWebsocket, number>();
  private readonly enabledListeners = new Set<() => void>();

  private readonly ping: IdleProbe = (provider, at) => {
    const socket = provider.configuration.websocketProvider;
    socket.webSocket?.send(COLLAB_PING_FRAME);
    this.pingedAt.set(socket, at);
  };

  constructor(ticker: LivenessTicker, options: CollaborationLivenessOptions = {}) {
    this.ticker = ticker;
    this.fallbackProbe = options.fallbackProbe;
    this.now = options.now ?? Date.now;
    this.onUnansweredPing = options.onUnansweredPing ?? (() => {});
  }

  get enabled(): boolean {
    return this.mode !== null;
  }

  private get idleProbe(): IdleProbe | undefined {
    return this.enabled ? this.ping : this.fallbackProbe;
  }

  setMode(mode: CollabLivenessMode | null): void {
    const wasEnabled = this.enabled;
    this.mode = this.refused ? null : mode;
    this.syncTicker();
    if (this.enabled === wasEnabled) return;
    for (const listener of this.enabledListeners) listener();
  }

  onEnabledChange(listener: () => void): () => void {
    this.enabledListeners.add(listener);
    return () => {
      this.enabledListeners.delete(listener);
    };
  }

  shouldRenewAwareness(awareness: Awareness): boolean {
    return !this.enabled || hasAudience(awareness);
  }

  track(provider: HocuspocusProvider): void {
    if (this.tracked.has(provider)) return;
    const awareness = provider.awareness;
    const onAwarenessChange = ({ added }: { added: number[] }): void => {
      if (!this.enabled || awareness === null) return;
      const local = awareness.getLocalState();
      if (local === null || !added.some((clientID) => isRemoteAudience(awareness, clientID)))
        return;
      awareness.setLocalState(local);
    };
    const onClose = ({ event }: { event?: { code?: number } }): void => {
      if (!this.enabled || event?.code !== MESSAGE_TOO_BIG_CLOSE_CODE) return;
      const socket = provider.configuration.websocketProvider;
      const sentAt = this.pingedAt.get(socket);
      if (sentAt === undefined || socket.lastMessageReceived >= sentAt) return;
      this.refused = true;
      this.setMode(null);
      this.onUnansweredPing();
    };
    awareness?.on('change', onAwarenessChange);
    provider.on('close', onClose);
    const untrack = (): void => {
      if (this.tracked.get(provider) !== untrack) return;
      this.tracked.delete(provider);
      awareness?.off('change', onAwarenessChange);
      provider.off('close', onClose);
      this.syncTicker();
    };
    provider.on('destroy', untrack);
    this.tracked.set(provider, untrack);
    this.syncTicker();
  }

  tick(): void {
    const probe = this.idleProbe;
    if (probe === undefined) return;
    const at = this.now();
    const sockets = new Map<HocuspocusProviderWebsocket, HocuspocusProvider>();
    for (const provider of this.tracked.keys()) {
      if (this.enabled) holdLoneRenewal(provider.awareness, at);
      const socket = provider.configuration.websocketProvider;
      if (!sockets.has(socket)) sockets.set(socket, provider);
    }
    for (const [socket, provider] of sockets) {
      const webSocket = socket.webSocket;
      const lastMessageAt = socket.lastMessageReceived;
      if (webSocket?.readyState !== WEBSOCKET_OPEN || lastMessageAt === 0) continue;
      if (at - lastMessageAt < LIVENESS_IDLE_MS) continue;
      probe(provider, at);
    }
  }

  private syncTicker(): void {
    const wanted = this.idleProbe !== undefined && this.tracked.size > 0;
    if (wanted === this.ticking) return;
    this.ticking = wanted;
    if (wanted) this.ticker.start(() => this.tick());
    else this.ticker.stop();
  }
}
