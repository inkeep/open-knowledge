import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Hocuspocus } from '@hocuspocus/server';
import {
  AGENT_ICON_COLORS,
  colorFromSeed,
  iconFromClientName,
  LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
} from '@inkeep/openknowledge-core';
import { WebSocketServer } from 'ws';
import type { AcpThreadManager } from './acp/thread-manager.ts';
import { attachAcpThreadSocket } from './acp/thread-socket.ts';
import { toBroadcasterKey, validateAgentId } from './agent-id.ts';
import type { AgentPresenceBroadcaster } from './agent-presence.ts';
import type { AgentSessionManager } from './agent-sessions.ts';
import type { ConnectionKeys, RecordedConnectionKeys } from './connection-keys.ts';

import {
  admitRequestOrigin,
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isPeerAdmitted,
  recordConnectionPeer,
  stampIngressContext,
  tripsForwardedHeaderTripwire,
  warnForwardedHeaderRefusalOnce,
} from './ingress-policy.ts';
import type { PinoLogger } from './logger.ts';
import { BRAIN_MCP_CONNECTION_PREFIX, sentBrainConnectionId } from './mcp/brain/shared/caller.ts';
import { inServerDerivedPresenceNamespace } from './mcp/brain/shared/presence.ts';
import {
  handleCollabSocketError,
  incrementCollabMessageTooLarge,
  incrementThreadMessageTooLarge,
} from './metrics.ts';

const DEFAULT_KEEPALIVE_GRACE_MS = 10_000;
export const KEEPALIVE_PRESENCE_REFRESH_MS = 3_000;
const MAX_KEEPALIVE_IDENTITY_LEN = 256;

export const COLLAB_UPGRADE_ROUTES = ['/collab', '/collab/thread', '/collab/keepalive'] as const;

export const ATTACH_PROBE_ROUTE = '/collab/__attach_probe__';

type CollabUpgradeRoute = (typeof COLLAB_UPGRADE_ROUTES)[number];

export interface CollaborationHostOptions {
  hocuspocus: Hocuspocus;
  log: PinoLogger;
  sessionManager?: AgentSessionManager;
  agentPresenceBroadcaster?: AgentPresenceBroadcaster | null;
  keepaliveGraceMs?: number;
  acpThreadManager?: AcpThreadManager | null;
  toConnectionRequest?: (req: IncomingMessage) => Request;
  keepaliveCleanup?: 'connection' | 'recorded';
}

export interface CollaborationHost {
  readonly wss: WebSocketServer;
  readonly handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  shutdown(): Promise<void>;
}

export interface KeepaliveIdentity {
  displayName: string;
  clientName: string;
  colorSeed: string;
}

export function parseKeepaliveConnectionId(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const raw = new URL(url, 'http://localhost').searchParams.get('connectionId');
    const legacy = validateAgentId(raw);
    if (legacy !== null) return legacy;
    if (!raw?.startsWith(BRAIN_MCP_CONNECTION_PREFIX)) return null;
    const canonical = sentBrainConnectionId(raw.slice(BRAIN_MCP_CONNECTION_PREFIX.length));
    return canonical === raw ? canonical : null;
  } catch {
    return null;
  }
}

function sanitizeIdentityField(raw: string | null): string | null {
  if (raw === null || raw.length === 0 || raw.length > MAX_KEEPALIVE_IDENTITY_LEN) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejects control characters in awareness values
  return /[\u0000-\u001f\u007f]/.test(raw) ? null : raw;
}

export function parseKeepaliveIdentity(url: string | undefined): KeepaliveIdentity | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, 'http://localhost');
    const displayName = sanitizeIdentityField(parsed.searchParams.get('displayName'));
    const clientName = sanitizeIdentityField(parsed.searchParams.get('clientName'));
    const colorSeed = sanitizeIdentityField(parsed.searchParams.get('colorSeed'));
    return displayName === null || clientName === null || colorSeed === null
      ? null
      : { displayName, clientName, colorSeed };
  } catch {
    return null;
  }
}

export function createCollaborationHost(options: CollaborationHostOptions): CollaborationHost {
  const {
    hocuspocus,
    log,
    sessionManager,
    agentPresenceBroadcaster,
    acpThreadManager,
    toConnectionRequest,
  } = options;
  const ledger =
    options.keepaliveCleanup === 'recorded' ? sessionManager?.enableConnectionLedger() : undefined;
  const recordedCleanup = options.keepaliveCleanup === 'recorded';
  const releaseOwnedPresence = (connectionId: string, key: string): void => {
    const lifetime = keepaliveConnections.get(connectionId);
    const owned = lifetime?.ownedPresence;
    if (lifetime === undefined || owned === undefined) return;
    lifetime.ownedPresence = undefined;
    if (owned !== key) agentPresenceBroadcaster?.clearPresence(owned);
  };
  ledger?.observePresence((connectionId, key) => {
    if (agentPresenceBroadcaster?.getPresenceMap()[key] !== undefined)
      releaseOwnedPresence(connectionId, key);
  });
  if (ledger !== undefined)
    agentPresenceBroadcaster?.observePresenceSet((key) => {
      const identityDerived = agentPresenceBroadcaster.isIdentityDerived(key);
      for (const [connectionId, lifetime] of keepaliveConnections)
        if (identityDerived && lifetime.ownedPresence === key) lifetime.ownedPresence = undefined;
        else if (
          lifetime.ownedPresence !== undefined &&
          ledger.keysFor(connectionId)?.presence.includes(key)
        )
          releaseOwnedPresence(connectionId, key);
    });
  const keepaliveGraceMs = options.keepaliveGraceMs ?? DEFAULT_KEEPALIVE_GRACE_MS;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
  });
  const keepaliveGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const keepaliveConnections = new Map<
    string,
    { sockets: Set<object>; generation: number; ownedPresence: string | undefined }
  >();
  const keepaliveGraceInflight = new Set<Promise<void>>();
  const liveUpgradeSockets = new Set<Duplex>();
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;

  wss.on('error', (err) => log.error({ err }, 'WebSocketServer error'));

  const callerRefusal = (
    req: IncomingMessage,
  ): 'loopback-required' | 'host-not-allowed' | undefined => {
    if (!isPeerAdmitted(req.socket.remoteAddress)) return 'loopback-required';
    const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    if (!isHostAdmitted(host)) return 'host-not-allowed';
    return undefined;
  };
  const refuseInadmissibleUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    route: CollabUpgradeRoute,
  ): boolean => {
    const origin = req.headers.origin;
    const admission = admitRequestOrigin(origin, req.method, req.headers.host);
    const refusal = admission.admitted ? callerRefusal(req) : 'invalid-origin';
    if (refusal === undefined) return false;
    const remediation = !admission.admitted
      ? admission.detail
      : refusal === 'host-not-allowed'
        ? HOST_NOT_ADMITTED_REMEDIATION
        : undefined;
    log.warn(
      {
        url: req.url,
        refusal,
        host: req.headers.host,
        origin,
        remoteAddress: req.socket.remoteAddress,
        ...(remediation !== undefined ? { remediation } : {}),
      },
      `[collab] ${route} upgrade refused`,
    );
    socket.destroy();
    return true;
  };

  const trackSocket = (socket: Duplex, label: string): void => {
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (!handleCollabSocketError(err)) log.error({ err }, `${label} socket error`);
    });
    liveUpgradeSockets.add(socket);
    socket.once('close', () => liveUpgradeSockets.delete(socket));
  };

  const safelyHandleUpgrade = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    label: string,
    onConnection: Parameters<WebSocketServer['handleUpgrade']>[3],
  ): void => {
    try {
      wss.handleUpgrade(req, socket, head, onConnection);
    } catch (err) {
      log.error({ err, url: req.url }, `[collab] ${label} handleUpgrade threw`);
      try {
        socket.destroy();
      } catch {}
    }
  };

  const handleKeepalive = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (refuseInadmissibleUpgrade(req, socket, '/collab/keepalive')) return;
    trackSocket(socket, 'MCP keepalive');
    safelyHandleUpgrade(req, socket, head, 'keepalive', (ws) => {
      const connectionId = parseKeepaliveConnectionId(req.url);
      const lifetime = connectionId
        ? (keepaliveConnections.get(connectionId) ?? {
            sockets: new Set<object>(),
            generation: 0,
            ownedPresence: undefined,
          })
        : undefined;
      if (connectionId && lifetime) {
        lifetime.sockets.add(ws);
        lifetime.generation++;
        keepaliveConnections.set(connectionId, lifetime);
        ledger?.pin(connectionId);
      }
      if (connectionId) {
        const existing = keepaliveGraceTimers.get(connectionId);
        if (existing !== undefined) {
          clearTimeout(existing);
          keepaliveGraceTimers.delete(connectionId);
          log.info({ connectionId }, '[keepalive] reconnect during grace — timer cancelled');
        }
      }
      const recordedKeys = (): RecordedConnectionKeys | undefined =>
        connectionId === null ? undefined : ledger?.keysFor(connectionId);
      const connectionKeys = (): ConnectionKeys | undefined => {
        if (connectionId === null) return undefined;
        if (recordedCleanup) return recordedKeys();
        return { sessions: [connectionId], presence: [toBroadcasterKey(connectionId)] };
      };
      const refreshPresence = (): void => {
        for (const key of connectionKeys()?.presence ?? [])
          agentPresenceBroadcaster?.bumpPresenceTs(key);
        if (lifetime?.ownedPresence !== undefined)
          agentPresenceBroadcaster?.bumpPresenceTs(lifetime.ownedPresence);
      };
      const bootstrapPresence = (key: string): void => {
        if (!agentPresenceBroadcaster) return;
        const identity = parseKeepaliveIdentity(req.url);
        if (agentPresenceBroadcaster.getPresenceMap()[key]) {
          agentPresenceBroadcaster.bumpPresenceTs(key);
        } else if (identity) {
          try {
            const icon = iconFromClientName(identity.clientName);
            agentPresenceBroadcaster.setPresence(key, {
              displayName: identity.displayName,
              icon,
              color: AGENT_ICON_COLORS[icon] ?? colorFromSeed(identity.colorSeed),
              currentDoc: '(connected)',
              mode: 'idle',
              ts: Date.now(),
              docTs: Date.now(),
            });
          } catch (err) {
            log.error({ err, connectionId }, '[keepalive] presence bootstrap failed');
          }
        }
      };
      if (connectionId !== null && lifetime !== undefined) {
        const keepaliveKey = toBroadcasterKey(connectionId);
        if (!recordedCleanup) bootstrapPresence(keepaliveKey);
        else if ((ledger?.keysFor(connectionId)?.presence.length ?? 0) > 0) refreshPresence();
        else if (
          !inServerDerivedPresenceNamespace(keepaliveKey) &&
          !agentPresenceBroadcaster?.isIdentityDerived(keepaliveKey)
        ) {
          bootstrapPresence(keepaliveKey);
          lifetime.ownedPresence = keepaliveKey;
        }
      }
      const pingTimer = setInterval(() => {
        try {
          ws.ping();
        } catch {}
      }, 30_000);
      pingTimer.unref?.();
      const tsRefreshTimer = connectionId
        ? setInterval(refreshPresence, KEEPALIVE_PRESENCE_REFRESH_MS)
        : null;
      tsRefreshTimer?.unref?.();
      ws.on('close', () => {
        clearInterval(pingTimer);
        if (tsRefreshTimer !== null) clearInterval(tsRefreshTimer);
        lifetime?.sockets.delete(ws);
        if (!connectionId || !lifetime || lifetime.sockets.size > 0 || shuttingDown) return;
        const generation = lifetime.generation;
        const isCurrent = () =>
          !shuttingDown &&
          keepaliveConnections.get(connectionId) === lifetime &&
          lifetime.generation === generation &&
          lifetime.sockets.size === 0;
        const timer = setTimeout(() => {
          if (!isCurrent()) return;
          keepaliveGraceTimers.delete(connectionId);
          const work = (async () => {
            const recorded = recordedKeys();
            const keys = recordedCleanup ? recorded : connectionKeys();
            if (keys === undefined && ledger?.wasEvicted(connectionId))
              log.warn(
                { connectionId },
                '[keepalive] grace expired — this connection aged out of the connection ledger before its keepalive opened, so none of its sessions were closed',
              );
            else if (keys === undefined)
              log.info(
                { connectionId },
                '[keepalive] grace expired — no sessions recorded for this connection',
              );
            else if (recorded !== undefined && recorded.droppedKeys > 0)
              log.warn(
                {
                  connectionId,
                  sessions: recorded.sessions.length,
                  droppedKeys: recorded.droppedKeys,
                },
                '[keepalive] grace expired — cleaning up sessions; keys past the per-connection bound were dropped and stay open',
              );
            else
              log.info(
                { connectionId, sessions: keys.sessions.length },
                '[keepalive] grace expired — cleaning up sessions',
              );
            try {
              for (const key of keys?.sessions ?? [])
                await sessionManager?.closeAllForAgent(key, isCurrent);
            } catch (err) {
              log.error({ err, connectionId }, '[keepalive] closeAllForAgent failed');
            }
            if (!isCurrent()) return;
            const owned = lifetime.ownedPresence;
            lifetime.ownedPresence = undefined;
            try {
              for (const key of keys?.presence ?? []) agentPresenceBroadcaster?.clearPresence(key);
              if (owned !== undefined) agentPresenceBroadcaster?.clearPresence(owned);
            } catch (err) {
              log.error({ err, connectionId }, '[keepalive] clearPresence failed');
            }
            if (!isCurrent()) return;
            keepaliveConnections.delete(connectionId);
            ledger?.unpin(connectionId, recorded);
          })();
          keepaliveGraceInflight.add(work);
          void work.finally(() => keepaliveGraceInflight.delete(work));
        }, keepaliveGraceMs);
        timer.unref?.();
        keepaliveGraceTimers.set(connectionId, timer);
        log.info(
          { connectionId, graceMs: keepaliveGraceMs },
          '[keepalive] disconnected — grace timer started',
        );
      });
      ws.on('error', (err: NodeJS.ErrnoException) => {
        if (!handleCollabSocketError(err)) log.error({ err }, 'MCP keepalive WS error');
        ws.terminate();
      });
    });
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    if (!req.url?.startsWith('/collab')) return false;
    log.info(
      {
        url: req.url,
        protocol: req.headers['sec-websocket-protocol'] ?? 'none',
        host: req.headers.host ?? 'none',
        origin: req.headers.origin ?? 'none',
      },
      '[collab] upgrade received',
    );
    stampIngressContext(req, {});
    if (tripsForwardedHeaderTripwire(req)) {
      log.warn(
        { url: req.url, host: req.headers.host },
        '[ingress] refused proxied WS upgrade: a local server serves only this machine',
      );
      warnForwardedHeaderRefusalOnce(log, 'collab-upgrade');
      socket.destroy();
      return true;
    }
    if (req.url.startsWith('/collab/thread')) {
      if (refuseInadmissibleUpgrade(req, socket, '/collab/thread')) return true;
      if (acpThreadManager === undefined || acpThreadManager === null) {
        log.debug(
          { url: req.url, host: req.headers.host, origin: req.headers.origin },
          '[collab] /collab/thread upgrade refused',
        );
        socket.destroy();
        return true;
      }
      trackSocket(socket, 'ACP thread');
      safelyHandleUpgrade(req, socket, head, 'thread', (ws) =>
        attachAcpThreadSocket(
          ws,
          acpThreadManager,
          log,
          LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
          incrementThreadMessageTooLarge,
        ),
      );
      return true;
    }
    if (req.url.startsWith('/collab/keepalive')) {
      handleKeepalive(req, socket, head);
      return true;
    }
    if (refuseInadmissibleUpgrade(req, socket, '/collab')) return true;
    trackSocket(socket, 'Upgrade');
    log.info({ url: req.url }, '[collab] handleUpgrade starting');
    safelyHandleUpgrade(req, socket, head, 'collaboration', (ws) => {
      const connectionsBefore = hocuspocus.getConnectionsCount?.() ?? -1;
      const connectionRequest = toConnectionRequest?.(req) ?? (req as unknown as Request);
      recordConnectionPeer(connectionRequest, req);
      const clientConnection = hocuspocus.handleConnection(ws, connectionRequest);
      log.info({ url: req.url, connectionsBefore }, '[collab] handshake complete');
      let closedByPolicy = false;
      ws.on('message', (data: ArrayBuffer | Buffer) => {
        if (closedByPolicy) return;
        if (data.byteLength > LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT) {
          closedByPolicy = true;
          incrementCollabMessageTooLarge();
          log.warn(
            {
              event: 'collab-message-too-large',
              bytes: data.byteLength,
              limit: LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
            },
            'Collab WebSocket message rejected before Yjs processing',
          );
          ws.close(1009, 'Message Too Big');
          return;
        }
        clientConnection.handleMessage(new Uint8Array(data as Buffer));
      });
      ws.on('close', (code: number, reason: Buffer) =>
        clientConnection.handleClose({ code, reason: reason.toString() }),
      );
      ws.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
          incrementCollabMessageTooLarge();
          log.warn(
            { event: 'collab-message-too-large', limit: LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT },
            'Collab WebSocket frame rejected by ws maxPayload before Yjs processing',
          );
          return;
        }
        if (!handleCollabSocketError(err)) log.error({ err }, 'WebSocket error');
        ws.terminate();
      });
    });
    return true;
  };

  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      shuttingDown = true;
      for (const socket of liveUpgradeSockets) {
        try {
          socket.destroy();
        } catch {}
      }
      liveUpgradeSockets.clear();
      for (const timer of keepaliveGraceTimers.values()) clearTimeout(timer);
      keepaliveGraceTimers.clear();
      keepaliveConnections.clear();
      await Promise.allSettled(keepaliveGraceInflight);
    })();
    return shutdownPromise;
  };

  return { wss, handleUpgrade, shutdown };
}
