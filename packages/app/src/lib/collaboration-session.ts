import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  type HocuspocusProviderWebsocketConfiguration,
  WebSocketStatus,
} from '@hocuspocus/provider';
import {
  CLOUD_COLLABORATION_CONNECTION_EVENT,
  CLOUD_COLLABORATION_REFUSED_EVENT,
  type CloudCollaborationConnectionDetail,
  type CloudCollaborationRefusedDetail,
  COLLABORATION_REJECTION,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import type { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  SUBSCRIPTION_QUICK_RETRIES,
  subscriptionRetryDelayMs,
} from '@inkeep/openknowledge-core/collaboration-reconnect';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import {
  CODE_BLOCK_COMMENT_FRAGMENT_FORMAT,
  parseFragmentFormatNotice,
} from '@inkeep/openknowledge-core/protocol-version';
import { propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import * as decoding from 'lib0/decoding';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { documentLineageId } from '@/editor/extensions/doc-context';
import { withExpectedBrainId } from './auth-token';
import { getBrainScopeGeneration, getShownBrain } from './brain-scope';
import { earlyCollaborationSocket, mintTraceparent } from './cloud-startup';
import { codeBlockCommentProviders, hasCodeBlockCommentAnchor } from './code-block-comment-support';
import type { CollaborationLifecycle, CollaborationSuspendReason } from './collaboration-lifecycle';
import { getCollaborationLiveness } from './collaboration-liveness-runtime';
import { applyCloudReconnectBackoff } from './collaboration-reconnect';
import type { RelayedCollaborationSocketClass } from './data/clients/clients';
import { clients } from './data/clients/installed-clients';
import {
  noteDocumentLineage,
  noteDocumentName,
  recordCollaborationEvent,
  recordConnectionPhase,
  recordRemoteUpdate,
} from './local-diagnostics/recorder';
import type {
  CollaborationProviderConfiguration,
  ManagedCollaborationProviderOptions,
} from './managed-collaboration-provider';
import { mark } from './perf/mark';
import './desktop-bridge-types';
import {
  beginServerExchange,
  noteServerAnswered,
  noteServerLost,
  type ServerExchange,
} from './server-reachability';

type TransportState = 'active' | 'suspended' | 'resuming' | 'withdrawn' | 'disposed';
const TRACER_NAME = 'openknowledge-app';
const ACKNOWLEDGEMENT_RECEIPT_LIMIT = 1024;
const RETRIED_REFUSALS = [
  COLLABORATION_REJECTION.temporarilyUnavailable,
  COLLABORATION_REJECTION.residentLimit,
] as const;
export type RetriedRefusal = (typeof RETRIED_REFUSALS)[number];
const RETRIED_REFUSAL_SET: ReadonlySet<string> = new Set(RETRIED_REFUSALS);
export function isRetriedRefusal(reason: string): reason is RetriedRefusal {
  return RETRIED_REFUSAL_SET.has(reason);
}
const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.values(COLLABORATION_REJECTION));

export interface CollaborationSessionOptions {
  websocket?: Partial<HocuspocusProviderWebsocketConfiguration>;
  tabIdentity?: { principalId: string; tabSessionId: string };
  localBrainId?: string;
  liveness?: CollaborationLiveness;
}

interface Subscription {
  provider: HocuspocusProvider;
  eligible: boolean;
  suspended: boolean;
  silenced: boolean;
  revision: number;
  preparedRevision: number;
  deferredFragmentSync: boolean;
  options: ManagedCollaborationProviderOptions;
  cleanup: () => void;
  retainedAwareness?: Record<string, unknown> | null;
  timer?: ReturnType<typeof setInterval>;
  retryTimer?: ReturnType<typeof setTimeout>;
  refusalRetry?: () => void;
  retryAttempts: number;
}

function publishConnection(detail: CloudCollaborationConnectionDetail): void {
  recordConnectionPhase(detail);
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new window.CustomEvent<CloudCollaborationConnectionDetail>(
      CLOUD_COLLABORATION_CONNECTION_EVENT,
      { detail },
    ),
  );
}

function silentUntilClaimed(configuration: CollaborationProviderConfiguration): {
  document: Y.Doc;
  awareness: Awareness | null;
} {
  const document = configuration.document ?? new Y.Doc();
  let awareness = configuration.awareness;
  if (awareness === undefined) {
    awareness = new Awareness(document);
    awareness.setLocalState(null);
  }
  return { document, awareness };
}

function allowCurrentHumanPresenceReplay(awareness: Awareness): void {
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID) continue;
    const presence: unknown = state.humanPresence;
    if (typeof presence !== 'object' || presence === null || !('user' in presence)) continue;
    const { user } = presence;
    if (typeof user !== 'object' || user === null || !('type' in user) || user.type !== 'human') {
      continue;
    }
    const meta = awareness.meta.get(clientId);
    if (meta !== undefined) awareness.meta.set(clientId, { ...meta, clock: meta.clock - 1 });
  }
}

function shownCloudBrainRelay(): RelayedCollaborationSocketClass | undefined {
  if (typeof window === 'undefined' || window.okDesktop === undefined) return undefined;
  if (getShownBrain()?.kind !== 'cloud') return undefined;
  return clients().thisComputer?.relayedCollaborationSocket;
}

const providerSessions = new WeakMap<HocuspocusProvider, CollaborationSession>();

export function collaborationSessionFor(provider: HocuspocusProvider): CollaborationSession {
  const session = providerSessions.get(provider);
  if (!session) throw new Error('Collaboration provider has no session owner');
  return session;
}

export function cancelCollaborationSubscription(provider: HocuspocusProvider): void {
  providerSessions.get(provider)?.detach(provider);
}

export function retryRefusedCollaborationNow(provider: HocuspocusProvider): boolean {
  return providerSessions.get(provider)?.retryRefusedSubscriptionNow(provider) ?? false;
}

export function isRefusedCollaborationRetryQueued(
  provider: HocuspocusProvider,
): boolean | undefined {
  return providerSessions.get(provider)?.isRefusalRetryQueued(provider);
}

export function watchRefusedCollaborationRetry(
  provider: HocuspocusProvider,
  onQueued: (queued: boolean) => void,
): () => void {
  return providerSessions.get(provider)?.watchRefusalRetry(provider, onQueued) ?? (() => {});
}

export function isPhysicalCollaborationClose(
  provider: HocuspocusProvider,
  event: object | undefined,
): boolean {
  return event !== undefined && (providerSessions.get(provider)?.isTransportClose(event) ?? false);
}

export class CollaborationSession {
  readonly id = crypto.randomUUID();
  readonly traceId: string;
  private readonly physicalCloses = new WeakSet<object>();
  readonly websocket: HocuspocusProviderWebsocket;
  readonly url: string;
  readonly localBrainId: string | undefined;
  private readonly tabIdentity?: { readonly principalId: string; readonly tabSessionId: string };
  private readonly subscriptions = new Map<HocuspocusProvider, Subscription>();
  private readonly refusalRetryWatchers = new WeakMap<HocuspocusProvider, Set<() => void>>();
  private state: TransportState;
  private generation = 0;
  private preparedGeneration = -1;
  private removePendingResume?: () => void;
  private readonly identitySuspended = new Set<Subscription>();
  private readonly unregister: () => void;
  readonly lifecycle: CollaborationLifecycle;
  readonly liveness: CollaborationLiveness;
  private holdClosed = false;
  private lossListener: (() => void) | null = null;
  private readonly authenticatedListeners = new Set<() => void>();
  private heldAfterLoss = false;
  private addressNamed = true;
  private closingByPage = false;
  private socketExchange: ServerExchange = beginServerExchange();
  private removeLivenessListener?: () => void;
  private readonly acknowledgementOverflow = new Set<string>();
  private readonly acknowledgements = new Map<string, Array<{ applied?: () => void }>>();

  constructor(
    url: string,
    lifecycle: CollaborationLifecycle,
    {
      websocket: configuration = {},
      tabIdentity,
      localBrainId,
      liveness = getCollaborationLiveness(),
    }: CollaborationSessionOptions = {},
  ) {
    this.tabIdentity = tabIdentity === undefined ? undefined : { ...tabIdentity };
    this.localBrainId = localBrainId;
    this.lifecycle = lifecycle;
    this.liveness = liveness;
    this.url = url;
    const relay =
      configuration.WebSocketPolyfill === undefined ? shownCloudBrainRelay() : undefined;
    const early =
      configuration.WebSocketPolyfill === undefined && relay === undefined
        ? earlyCollaborationSocket()
        : undefined;
    const carrier: Record<string, string> = {};
    if (early === undefined) {
      const transportSpan = trace
        .getTracer(TRACER_NAME)
        .startSpan(
          'ok.collaboration.session',
          { attributes: { 'collaboration.session.id': this.id } },
          ROOT_CONTEXT,
        );
      propagation.inject(trace.setSpan(ROOT_CONTEXT, transportSpan), carrier);
      transportSpan.end();
    }
    const traceparent = early?.traceparent ?? carrier.traceparent ?? mintTraceparent();
    this.traceId = traceparent.slice(3, 35);
    const transportUrl = new URL(url, globalThis.location?.href ?? 'http://localhost');
    transportUrl.searchParams.set('traceparent', traceparent);
    if (carrier.tracestate) transportUrl.searchParams.set('tracestate', carrier.tracestate);
    this.state = lifecycle.isSuspended ? 'suspended' : 'active';
    const socketClass = relay ?? early?.Socket;
    this.websocket = new HocuspocusProviderWebsocket({
      ...configuration,
      ...(socketClass === undefined ? {} : { WebSocketPolyfill: socketClass }),
      url: transportUrl.toString(),
      autoConnect: false,
    });
    applyCloudReconnectBackoff(this.websocket);
    const connect = this.websocket.connect.bind(this.websocket);
    this.websocket.connect = async () => {
      if (
        this.state === 'withdrawn' ||
        this.state === 'disposed' ||
        this.holdClosed ||
        this.heldAfterLoss
      )
        return;
      if (!this.addressNamed && this.lossListener !== null) {
        this.holdIfLost();
        return;
      }
      return connect();
    };
    const disconnect = this.websocket.disconnect.bind(this.websocket);
    this.websocket.disconnect = () => {
      if (this.websocket.webSocket !== null) this.closingByPage = true;
      if (this.lossListener !== null) this.addressNamed = false;
      disconnect();
    };
    const send = this.websocket.send.bind(this.websocket);
    this.websocket.send = (message: Uint8Array) => {
      if (this.state === 'withdrawn' || this.state === 'disposed') return;
      if (message.byteLength === 1) return send(message);
      const decoder = decoding.createDecoder(message);
      const address = decoding.readVarString(decoder);
      const type = decoding.readVarUint(decoder);
      if (type === 0) {
        const subtype = decoding.readVarUint(decoder);
        if (subtype === 1 || subtype === 2) {
          const provider = this.websocket.configuration.providerMap.get(address);
          const subscription = provider && this.subscriptions.get(provider);
          if (subscription && this.shouldDeferFragmentSync(subscription)) {
            subscription.deferredFragmentSync = true;
            subscription.provider.synced = false;
            return;
          }
          if (this.websocket.webSocket?.readyState !== 1) return send(message);
          if (subscription && subtype === 1) subscription.deferredFragmentSync = false;
          const pending = this.acknowledgements.get(address) ?? [];
          if (
            pending.length < ACKNOWLEDGEMENT_RECEIPT_LIMIT &&
            !this.acknowledgementOverflow.has(address)
          ) {
            const observe = subscription?.options.prepareDocumentReceipt;
            pending.push({
              applied: observe?.(decoding.readVarUint8Array(decoder)).applied,
            });
            this.acknowledgements.set(address, pending);
          } else {
            if (!this.acknowledgementOverflow.has(address))
              console.warn(
                JSON.stringify({
                  event: 'ok-collab-receipt-overflow',
                  docName: provider?.configuration.name,
                  limit: ACKNOWLEDGEMENT_RECEIPT_LIMIT,
                }),
              );
            this.acknowledgementOverflow.add(address);
            pending.length = 0;
          }
        }
      }
      send(message);
    };
    this.websocket.on('status', ({ status }: { status: WebSocketStatus }) => {
      recordCollaborationEvent('status', { detail: { status } });
      if (status === WebSocketStatus.Connecting) this.socketExchange = beginServerExchange();
    });
    this.websocket.on('message', ({ data }: { data: ArrayBuffer | string }) => {
      noteServerAnswered(this.socketExchange);
      if (typeof data === 'string' || data.byteLength === 1) return;
      const decoder = decoding.createDecoder(new Uint8Array(data));
      const address = decoding.readVarString(decoder);
      if (decoding.readVarUint(decoder) !== 8) return;
      const receipt = this.acknowledgements.get(address)?.shift();
      if (receipt === undefined) return;
      const applied = decoding.readVarInt(decoder) === 1;
      if (applied) receipt.applied?.();
    });
    this.websocket.on('connect', () => {
      publishConnection({ traceId: this.traceId, phase: 'open' });
    });
    this.websocket.on('close', ({ event }: { event?: { code?: unknown } }) => {
      publishConnection({
        traceId: this.traceId,
        phase: 'close',
        ...(typeof event?.code === 'number' ? { code: event.code } : {}),
      });
      noteServerLost();
      if (event) this.physicalCloses.add(event);
      this.generation += 1;
      this.acknowledgements.clear();
      this.acknowledgementOverflow.clear();
      for (const { provider } of this.subscriptions.values()) {
        if (
          provider.configuration.name === SYSTEM_DOC_NAME &&
          provider.isAttached &&
          provider.awareness
        ) {
          allowCurrentHumanPresenceReplay(provider.awareness);
        }
        codeBlockCommentProviders.delete(provider);
        provider.synced = false;
      }
      const closedByPage = this.closingByPage;
      this.closingByPage = false;
      if (this.lossListener !== null) this.addressNamed = false;
      if (!closedByPage) this.holdIfLost();
    });
    this.unregister = lifecycle.register({
      prepareSuspend: () => this.prepareSuspend(),
      canSuspend: () => this.canSuspend(),
      suspend: (reason) => this.suspend(reason),
      resume: () => this.resume(),
      onError: (error) => console.warn('[collaboration-session] lifecycle failed', error),
    });
  }

  isTransportClose(event: object): boolean {
    return this.physicalCloses.has(event);
  }

  get suspended(): boolean {
    return this.state === 'suspended';
  }

  get closedOnPurpose(): boolean {
    return this.state === 'suspended' || this.state === 'withdrawn';
  }

  holdOnLoss(onLost: () => void): () => void {
    this.lossListener = onLost;
    return () => {
      if (this.lossListener === onLost) this.lossListener = null;
    };
  }

  get hasLossListener(): boolean {
    return this.lossListener !== null;
  }

  subscribeAuthenticated(listener: () => void): () => void {
    this.authenticatedListeners.add(listener);
    return () => {
      this.authenticatedListeners.delete(listener);
    };
  }

  releaseHold(): void {
    if (!this.heldAfterLoss) return;
    this.heldAfterLoss = false;
    this.addressNamed = true;
    if (this.state === 'active' && this.websocket.configuration.providerMap.size > 0)
      void this.websocket.connect();
  }

  private holdIfLost(): void {
    const onLost = this.lossListener;
    if (
      onLost === null ||
      this.heldAfterLoss ||
      this.state === 'withdrawn' ||
      this.state === 'disposed'
    )
      return;
    this.heldAfterLoss = true;
    this.websocket.disconnect();
    onLost();
  }

  withdrawIdentity(): void {
    if (this.state === 'withdrawn' || this.state === 'disposed') return;
    const lifecycleSuspended = this.state === 'suspended';
    this.state = 'withdrawn';
    this.generation += 1;
    this.removePendingResume?.();
    this.removePendingResume = undefined;
    for (const subscription of this.subscriptions.values()) {
      if (lifecycleSuspended || !subscription.suspended) this.identitySuspended.add(subscription);
      this.suspendSubscription(subscription.provider);
      this.detachSubscription(subscription.provider);
    }
    this.websocket.disconnect();
  }

  restoreIdentity(): void {
    if (this.state !== 'withdrawn') return;
    this.state = this.lifecycle.isSuspended ? 'suspended' : 'resuming';
    this.generation += 1;
    if (this.state === 'resuming') {
      for (const subscription of this.identitySuspended) {
        if (!subscription.eligible || subscription.options.canResume?.() === false) continue;
        subscription.suspended = false;
        subscription.options.onResume?.();
      }
      this.connectResumedSubscriptions();
    }
    this.identitySuspended.clear();
  }

  createProvider(configuration: CollaborationProviderConfiguration): HocuspocusProvider {
    if (this.state === 'disposed') throw new Error('Collaboration session is disposed');
    noteDocumentName(configuration.name);
    const identity = this.tabIdentity;
    const localBrainId = this.localBrainId;
    let token = configuration.token;
    if (identity !== undefined) {
      token = async () => {
        const configured = configuration.token;
        const raw = typeof configured === 'function' ? await configured() : configured;
        const claim: unknown = raw ? JSON.parse(raw) : {};
        if (claim === null || typeof claim !== 'object' || Array.isArray(claim))
          throw new Error('Collaboration authentication token must be an object');
        const principalId = identity.principalId;
        if ('principalId' in claim && claim.principalId !== principalId)
          throw new Error('Collaboration token belongs to another account');
        return JSON.stringify({
          ...claim,
          principalId,
          tabSessionId: 'tabSessionId' in claim ? claim.tabSessionId : identity.tabSessionId,
        });
      };
    }
    if (localBrainId !== undefined) {
      const configured = token;
      token = async () => {
        const raw = typeof configured === 'function' ? await configured() : configured;
        return withExpectedBrainId(raw, localBrainId);
      };
    }
    const provider = new HocuspocusProvider({
      ...configuration,
      ...(this.liveness.enabled ? silentUntilClaimed(configuration) : {}),
      ...(token === undefined ? {} : { token }),
      websocketProvider: this.websocket,
      sessionAwareness: true,
      forceSyncInterval: false,
    });
    const subscription: Subscription = {
      provider,
      eligible: true,
      suspended: this.state === 'suspended' || this.state === 'withdrawn',
      silenced: false,
      revision: 0,
      preparedRevision: -1,
      deferredFragmentSync: false,
      retryAttempts: 0,
      options: {},
      cleanup: () => {},
    };
    const resumeDeferredFragmentSync = () => {
      if (
        !subscription.deferredFragmentSync ||
        !provider.isAuthenticated ||
        this.websocket.webSocket?.readyState !== 1 ||
        this.shouldDeferFragmentSync(subscription)
      )
        return;
      subscription.deferredFragmentSync = false;
      provider.forceSync();
    };
    const scopeGeneration = getBrainScopeGeneration();
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === provider)
        recordRemoteUpdate(provider.configuration.name, update.byteLength, scopeGeneration);
      else subscription.revision += 1;
      resumeDeferredFragmentSync();
    };
    const clearFragmentFormat = () => codeBlockCommentProviders.delete(provider);
    const onStateless = ({ payload }: { payload: string }) => {
      const format = parseFragmentFormatNotice(payload);
      if (format === undefined || !provider.isAuthenticated) return;
      if (format < CODE_BLOCK_COMMENT_FRAGMENT_FORMAT) {
        clearFragmentFormat();
        return;
      }
      codeBlockCommentProviders.add(provider);
      resumeDeferredFragmentSync();
    };
    const onAuthenticationFailed = ({ reason }: { reason: string }) => {
      clearFragmentFormat();
      recordCollaborationEvent('refused', {
        docName: provider.configuration.name,
        detail: { reason: KNOWN_REFUSALS.has(reason) ? reason : 'other' },
      });
      if (reason === 'brain-mismatch' && this.hasLossListener) {
        const socket = this.websocket.webSocket;
        if (socket?.readyState === 1) {
          console.warn(
            '[collaboration-session] the server at this address answered for another brain',
            {
              session: this.id,
              document: provider.configuration.name,
            },
          );
          socket.close();
        }
      }
      if (
        reason === COLLABORATION_REJECTION.residentLimit &&
        identity &&
        typeof window !== 'undefined'
      )
        window.dispatchEvent(
          new CustomEvent<CloudCollaborationRefusedDetail>(CLOUD_COLLABORATION_REFUSED_EVENT, {
            detail: { tabId: identity.tabSessionId },
          }),
        );
      if (!isRetriedRefusal(reason)) {
        this.clearSubscriptionRetry(subscription);
        return;
      }
      if (
        this.subscriptions.get(provider) !== subscription ||
        !this.isLive(subscription) ||
        !subscription.eligible ||
        subscription.suspended ||
        !provider.isAttached ||
        subscription.retryTimer !== undefined
      )
        return;
      if (subscription.retryAttempts === SUBSCRIPTION_QUICK_RETRIES)
        console.warn('[collaboration-session] subscription retry backoff reached slow cadence', {
          session: this.id,
          document: provider.configuration.name,
        });
      const delay = subscriptionRetryDelayMs(subscription.retryAttempts, Math.random());
      subscription.retryAttempts += 1;
      recordCollaborationEvent('retry', {
        docName: provider.configuration.name,
        detail: { attempt: subscription.retryAttempts, delayMs: Math.round(delay) },
      });
      const retry = () => {
        this.clearSubscriptionRetry(subscription);
        if (
          !this.isLive(subscription) ||
          !subscription.eligible ||
          subscription.suspended ||
          !provider.isAttached
        )
          return;
        this.detachSubscription(provider, { willRetry: true });
        this.attachSubscription(subscription);
      };
      subscription.retryTimer = setTimeout(retry, delay);
      this.setRefusalRetry(subscription, retry);
    };
    const onSynced = ({ state }: { state: boolean }) => {
      const lineageId = documentLineageId(provider.document);
      if (lineageId !== null)
        noteDocumentLineage(provider.configuration.name, lineageId, scopeGeneration);
      if (
        state &&
        (subscription.deferredFragmentSync || this.shouldDeferFragmentSync(subscription))
      ) {
        subscription.deferredFragmentSync = true;
        provider.synced = false;
        return;
      }
      recordCollaborationEvent('synced', {
        docName: provider.configuration.name,
        detail: { state },
      });
      if (state) this.clearSubscriptionRetry(subscription);
    };
    const onAcknowledged = ({ number }: { number: number }) => {
      if (number === 0) subscription.retryAttempts = 0;
    };
    const onAuthenticated = () => {
      for (const listener of this.authenticatedListeners) listener();
    };
    const supersedeQueuedRetry = () => this.clearSubscriptionRetry(subscription);
    provider.on('authenticated', onAuthenticated);
    provider.on('open', clearFragmentFormat);
    provider.on('open', supersedeQueuedRetry);
    provider.on('close', clearFragmentFormat);
    provider.on('stateless', onStateless);
    provider.on('authenticationFailed', onAuthenticationFailed);
    provider.on('synced', onSynced);
    provider.on('unsyncedChanges', onAcknowledged);
    provider.document.on('update', onUpdate);
    subscription.cleanup = () => {
      clearInterval(subscription.timer);
      this.clearSubscriptionRetry(subscription);
      provider.off('authenticationFailed', onAuthenticationFailed);
      provider.off('authenticated', onAuthenticated);
      provider.off('open', clearFragmentFormat);
      provider.off('open', supersedeQueuedRetry);
      provider.off('close', clearFragmentFormat);
      provider.off('stateless', onStateless);
      provider.off('synced', onSynced);
      provider.off('unsyncedChanges', onAcknowledged);
      provider.document.off('update', onUpdate);
    };
    this.subscriptions.set(provider, subscription);
    if (this.state === 'withdrawn') this.identitySuspended.add(subscription);
    this.generation += 1;
    providerSessions.set(provider, this);
    provider.on('destroy', () => this.release(provider));
    this.liveness.track(provider);
    queueMicrotask(() => {
      if (
        this.subscriptions.get(provider) === subscription &&
        subscription.eligible &&
        !subscription.suspended
      ) {
        this.attach(provider);
      }
    });
    return provider;
  }

  manage(provider: HocuspocusProvider, options: ManagedCollaborationProviderOptions): () => void {
    const subscription = this.subscriptions.get(provider);
    if (!subscription) throw new Error('Unknown collaboration subscription');
    subscription.options = options;
    this.generation += 1;
    if (this.state === 'suspended' || this.state === 'withdrawn') options.onSuspend?.();
    const interval = options.forceSyncInterval;
    if (interval !== undefined && interval > 0) {
      subscription.timer = setInterval(() => {
        if (
          this.state === 'active' &&
          subscription.eligible &&
          provider.isAttached &&
          (subscription.options.canForceSync?.() ?? true)
        ) {
          provider.forceSync();
        }
      }, interval);
    }
    return () => {
      clearInterval(subscription.timer);
      subscription.options = {};
    };
  }

  isSubscriptionSuspended(provider: HocuspocusProvider): boolean {
    return this.subscriptions.get(provider)?.suspended ?? false;
  }

  suspendSubscription(provider: HocuspocusProvider): void {
    const subscription = this.subscriptions.get(provider);
    if (!subscription || subscription.suspended) return;
    subscription.suspended = true;
    subscription.retryAttempts = 0;
    this.generation += 1;
    subscription.options.onSuspend?.();
    if (!subscription.silenced)
      subscription.retainedAwareness = provider.awareness?.getLocalState();
    subscription.silenced = false;
    provider.awareness?.setLocalState(null);
    this.detachSubscription(provider);
  }

  private isLive(subscription: Subscription): boolean {
    return this.state === 'active' || subscription.silenced;
  }

  private silenceSubscription(subscription: Subscription): void {
    subscription.silenced = true;
    const awareness = subscription.provider.awareness;
    const local = awareness?.getLocalState();
    if (local !== null || subscription.retainedAwareness === undefined) {
      subscription.retainedAwareness = local;
    }
    if (awareness && awareness.getLocalState() !== null) awareness.setLocalState(null);
  }

  private unsilenceSubscription(subscription: Subscription): void {
    subscription.silenced = false;
    const state = subscription.retainedAwareness;
    subscription.retainedAwareness = undefined;
    const awareness = subscription.provider.awareness;
    if (state === undefined || !awareness || (state === null && awareness.getLocalState() === null))
      return;
    awareness.setLocalState(state);
  }

  private endSilence(): void {
    this.removeLivenessListener?.();
    this.removeLivenessListener = undefined;
    const silenced = [...this.subscriptions.values()].filter((item) => item.silenced);
    if (silenced.length === 0) return;
    for (const subscription of silenced) this.suspendSubscription(subscription.provider);
    this.holdClosed = true;
    this.websocket.disconnect();
    this.websocket.configuration.initialDelay = 0;
  }

  resumeSubscription(provider: HocuspocusProvider): void {
    const subscription = this.subscriptions.get(provider);
    if (
      !subscription?.eligible ||
      this.state === 'disposed' ||
      subscription.options.canResume?.() === false
    )
      return;
    if (this.state === 'withdrawn') {
      if (subscription.suspended) this.identitySuspended.add(subscription);
      return;
    }
    if (subscription.suspended) {
      subscription.suspended = false;
      this.generation += 1;
      subscription.options.onResume?.();
    }
    this.connectResumedSubscriptions();
  }

  attach(provider: HocuspocusProvider): void {
    const subscription = this.subscriptions.get(provider);
    if (!subscription || this.state === 'disposed') return;
    subscription.eligible = true;
    if (subscription.options.canResume?.() === false) return;
    if (this.state === 'withdrawn') {
      if (subscription.suspended) this.identitySuspended.add(subscription);
      return;
    }
    if (this.state === 'suspended') return;
    if (subscription.suspended) {
      subscription.suspended = false;
      this.generation += 1;
      subscription.options.onResume?.();
    }
    if (this.state === 'active') this.attachSubscription(subscription);
  }

  private attachSubscription(subscription: Subscription): void {
    const { provider } = subscription;
    if (
      this.state === 'withdrawn' ||
      this.state === 'disposed' ||
      !subscription.eligible ||
      subscription.suspended ||
      subscription.options.canResume?.() === false ||
      subscription.retryTimer !== undefined ||
      provider.isAttached
    )
      return;
    provider.sessionId = `${this.id}-${crypto.randomUUID()}`;
    this.generation += 1;
    provider.synced = false;
    provider.attach();
    if (provider.isAttached) mark('ok/collab/attach', { docName: provider.configuration.name });
    if (subscription.retainedAwareness !== undefined) {
      provider.awareness?.setLocalState(subscription.retainedAwareness);
      subscription.retainedAwareness = undefined;
    }
    if (!this.websocket.shouldConnect) void this.websocket.connect();
  }

  private connectResumedSubscriptions(): void {
    const connect = () => {
      this.removePendingResume?.();
      this.removePendingResume = undefined;
      if (this.state === 'disposed' || this.state === 'withdrawn') return;
      if (this.state === 'resuming') this.state = 'active';
      for (const subscription of this.subscriptions.values()) {
        this.attachSubscription(subscription);
      }
    };
    if (!this.websocket.shouldConnect && this.websocket.status !== WebSocketStatus.Disconnected) {
      if (!this.removePendingResume) {
        this.websocket.on('disconnect', connect);
        this.removePendingResume = () => this.websocket.off('disconnect', connect);
      }
      return;
    }
    connect();
  }

  reopenDocumentConnection(provider: HocuspocusProvider): Promise<void> {
    if (
      provider.isAttached &&
      this.websocket.status === WebSocketStatus.Connected &&
      !provider.isAuthenticated
    ) {
      const address = provider.effectiveName;
      this.websocket.detach(provider);
      this.retireDocumentReceipts(address);
      provider.sessionId = `${this.id}-${crypto.randomUUID()}`;
      this.websocket.configuration.providerMap.set(provider.effectiveName, provider);
      this.generation += 1;
      return provider.onOpen(new Event('open'));
    }
    return provider.sendToken();
  }

  deferDocumentReopen(provider: HocuspocusProvider): boolean {
    const subscription = this.subscriptions.get(provider);
    if (
      !subscription ||
      !this.isLive(subscription) ||
      !subscription.eligible ||
      subscription.suspended ||
      subscription.retryTimer !== undefined
    )
      return false;
    this.detachSubscription(provider, { willRetry: true });
    const delay = subscriptionRetryDelayMs(subscription.retryAttempts, Math.random());
    subscription.retryAttempts += 1;
    subscription.retryTimer = setTimeout(() => {
      subscription.retryTimer = undefined;
      if (this.subscriptions.get(provider) !== subscription || !this.isLive(subscription)) return;
      this.attachSubscription(subscription);
    }, delay);
    return true;
  }

  documentReceiptsOverflowed(provider: HocuspocusProvider): boolean {
    return this.acknowledgementOverflow.has(provider.effectiveName);
  }

  isDocumentFragmentSyncDeferred(provider: HocuspocusProvider): boolean {
    return this.subscriptions.get(provider)?.deferredFragmentSync === true;
  }

  private retireDocumentReceipts(address: string): void {
    this.acknowledgements.delete(address);
    this.acknowledgementOverflow.delete(address);
  }

  detach(provider: HocuspocusProvider): void {
    const subscription = this.subscriptions.get(provider);
    if (!subscription) return;
    subscription.eligible = false;
    subscription.retryAttempts = 0;
    this.generation += 1;
    this.detachSubscription(provider);
  }

  retryRefusedSubscriptionNow(provider: HocuspocusProvider): boolean {
    const retry = this.subscriptions.get(provider)?.refusalRetry;
    if (retry === undefined) return false;
    retry();
    return true;
  }

  isRefusalRetryQueued(provider: HocuspocusProvider): boolean {
    return this.subscriptions.get(provider)?.refusalRetry !== undefined;
  }

  watchRefusalRetry(provider: HocuspocusProvider, onQueued: (queued: boolean) => void): () => void {
    let watchers = this.refusalRetryWatchers.get(provider);
    if (watchers === undefined) {
      watchers = new Set();
      this.refusalRetryWatchers.set(provider, watchers);
    }
    const watcher = () => onQueued(this.isRefusalRetryQueued(provider));
    watchers.add(watcher);
    watcher();
    return () => {
      watchers.delete(watcher);
    };
  }

  private setRefusalRetry(subscription: Subscription, retry: (() => void) | undefined): void {
    if (subscription.refusalRetry === retry) return;
    subscription.refusalRetry = retry;
    for (const watcher of this.refusalRetryWatchers.get(subscription.provider) ?? []) watcher();
  }

  private clearSubscriptionRetry(subscription: Subscription): void {
    clearTimeout(subscription.retryTimer);
    subscription.retryTimer = undefined;
    this.setRefusalRetry(subscription, undefined);
  }

  private detachSubscription(
    provider: HocuspocusProvider,
    { willRetry = false }: { willRetry?: boolean } = {},
  ): void {
    const subscription = this.subscriptions.get(provider);
    const wasAttached = provider.isAttached;
    const wasRetrying = subscription?.retryTimer !== undefined;
    if (subscription) this.clearSubscriptionRetry(subscription);
    codeBlockCommentProviders.delete(provider);
    provider.detach();
    this.retireDocumentReceipts(provider.effectiveName);
    provider.synced = false;
    if (wasAttached && !provider.isAttached)
      mark('ok/collab/detach', { docName: provider.configuration.name });
    if (!willRetry && (wasAttached || wasRetrying)) subscription?.options.onSubscriptionEnd?.();
    if (
      !willRetry &&
      this.state === 'suspended' &&
      this.lifecycle.isSuspended &&
      ![...this.subscriptions.values()].some((item) => item.provider.isAttached)
    ) {
      this.websocket.disconnect();
    }
  }

  release(provider: HocuspocusProvider): void {
    const subscription = this.subscriptions.get(provider);
    if (!subscription) return;
    this.detach(provider);
    subscription.cleanup();
    this.subscriptions.delete(provider);
    this.identitySuspended.delete(subscription);
    providerSessions.delete(provider);
  }

  dispose(): void {
    if (this.state === 'disposed') return;
    this.state = 'disposed';
    this.generation += 1;
    this.lossListener = null;
    this.unregister();
    this.removePendingResume?.();
    this.removeLivenessListener?.();
    this.removeLivenessListener = undefined;
    for (const provider of this.subscriptions.keys()) this.release(provider);
    this.websocket.destroy();
  }

  private async prepareSuspend(): Promise<boolean> {
    const generation = this.generation;
    const subscriptions = [...this.subscriptions.values()];
    const readiness = await Promise.all(
      subscriptions.map(async (subscription) => {
        if (subscription.options.prepareSuspend && !(await subscription.options.prepareSuspend())) {
          return false;
        }
        subscription.preparedRevision = subscription.revision;
        return true;
      }),
    );
    this.preparedGeneration = generation;
    if (generation === this.generation && readiness.every(Boolean)) return true;
    const veto = generation === this.generation ? 'subscription-not-ready' : 'session-changed';
    recordCollaborationEvent('suspend-deferred', { detail: { reason: veto } });
    console.warn('[collaboration-session] suspension deferred', { session: this.id, reason: veto });
    return false;
  }

  private canSuspend(): boolean {
    return (
      (this.state === 'active' || this.state === 'withdrawn') &&
      this.preparedGeneration === this.generation &&
      [...this.subscriptions.values()].every(
        (subscription) =>
          subscription.preparedRevision === subscription.revision &&
          (subscription.options.canSuspend?.() ?? true),
      )
    );
  }

  private shouldDeferFragmentSync({ provider }: Subscription): boolean {
    return (
      (!provider.isAuthenticated ||
        !codeBlockCommentProviders.has(provider) ||
        this.websocket.webSocket?.readyState !== 1) &&
      hasCodeBlockCommentAnchor(provider.document)
    );
  }

  private suspend(reason: CollaborationSuspendReason): void {
    if (this.state === 'suspended') {
      if (reason === 'requested') this.endSilence();
      return;
    }
    if (!this.canSuspend()) throw new Error('Collaboration suspension preparation changed');
    if (this.state === 'withdrawn') return;
    recordCollaborationEvent('suspend', { detail: { reason } });
    this.state = 'suspended';
    this.generation += 1;
    const keepConnected = reason === 'hidden' && this.liveness.enabled;
    for (const subscription of this.subscriptions.values()) {
      if (
        keepConnected &&
        subscription.options.connectedWhileHidden === true &&
        subscription.eligible &&
        !subscription.suspended &&
        subscription.provider.isAttached
      ) {
        this.silenceSubscription(subscription);
      } else {
        this.suspendSubscription(subscription.provider);
      }
    }
    if (![...this.subscriptions.values()].some((item) => item.silenced)) {
      this.websocket.disconnect();
      return;
    }
    this.removeLivenessListener = this.liveness.onEnabledChange(() => {
      if (!this.liveness.enabled) this.endSilence();
    });
  }

  private resume(): void {
    if (this.state !== 'suspended') return;
    recordCollaborationEvent('resume');
    this.holdClosed = false;
    this.removeLivenessListener?.();
    this.removeLivenessListener = undefined;
    for (const subscription of this.subscriptions.values()) {
      if (subscription.silenced) this.unsilenceSubscription(subscription);
    }
    this.state = 'resuming';
    this.generation += 1;
    for (const subscription of this.subscriptions.values()) {
      if (!subscription.eligible || subscription.options.canResume?.() === false) continue;
      if (subscription.suspended) {
        subscription.suspended = false;
        subscription.options.onResume?.();
      }
    }
    this.connectResumedSubscriptions();
  }
}
