import { HocuspocusProvider } from '@hocuspocus/provider';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import type { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
import * as Y from 'yjs';
import { trackDaemonProvider } from './collaboration-liveness.ts';
import { deriveCollabUrl } from './doc-connection.ts';
import type { DaemonTransport } from './transport.ts';

const LISTING_CHANNELS: ReadonlySet<string> = new Set(['files']);

const SERVER_INFO_CHANNEL = 'server-info';

const CONTENT_CHANNEL = 'content';

type ServerChangeReason = 'listing-changed' | 'content-changed' | 'server-restarted' | 'subscribed';

export interface ServerChangeFeedConfig {
  readonly serverUrl: string;
  readonly liveness: CollaborationLiveness;
  readonly transport?: DaemonTransport;
  readonly onChange: (reason: ServerChangeReason, docs?: readonly string[]) => void;
  readonly onLiveChange?: (live: boolean) => void;
}

export interface ServerChangeFeed {
  readonly live: boolean;
  stop(): void;
}

interface ParsedSignal {
  readonly channel: string;
  readonly serverInstanceId?: string;
  readonly docs?: readonly string[];
}

function parseSignal(payload: string): ParsedSignal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { ch, serverInstanceId, docs } = parsed as {
    ch?: unknown;
    serverInstanceId?: unknown;
    docs?: unknown;
  };
  if (typeof ch !== 'string') return null;
  return {
    channel: ch,
    ...(typeof serverInstanceId === 'string' && { serverInstanceId }),
    ...(Array.isArray(docs) &&
      docs.every((doc): doc is string => typeof doc === 'string') && { docs }),
  };
}

export function openServerChangeFeed(config: ServerChangeFeedConfig): ServerChangeFeed {
  const doc = new Y.Doc();
  let serverInstanceId: string | null = null;
  let stopped = false;
  let live = false;
  const notify = (reason: ServerChangeReason, docs?: readonly string[]) => {
    if (!stopped) config.onChange(reason, docs);
  };
  const setLive = (next: boolean) => {
    if (live === next) return;
    live = next;
    if (!stopped) config.onLiveChange?.(next);
  };
  const provider = new HocuspocusProvider({
    url: deriveCollabUrl(config.serverUrl),
    name: SYSTEM_DOC_NAME,
    document: doc,
    awareness: null,
    token: JSON.stringify({ clientConnectionType: 'folder_sync' }),
    ...(config.transport?.WebSocketPolyfill && {
      WebSocketPolyfill: config.transport.WebSocketPolyfill,
    }),
    onStateless: ({ payload }) => {
      const signal = parseSignal(payload);
      if (signal === null) return;
      if (LISTING_CHANNELS.has(signal.channel)) {
        notify('listing-changed');
        return;
      }
      if (signal.channel === CONTENT_CHANNEL) {
        notify('content-changed', signal.docs);
        return;
      }
      if (signal.channel !== SERVER_INFO_CHANNEL || signal.serverInstanceId === undefined) return;
      const previous = serverInstanceId;
      serverInstanceId = signal.serverInstanceId;
      if (previous !== null && previous !== signal.serverInstanceId) notify('server-restarted');
    },
    onSynced: ({ state }) => {
      if (!state) return;
      setLive(true);
      notify('subscribed');
    },
    onClose: () => setLive(false),
    onDisconnect: () => setLive(false),
    onAuthenticationFailed: () => setLive(false),
  });
  if (config.transport)
    applyCollaborationReconnectBackoff(provider.configuration.websocketProvider);
  trackDaemonProvider(config.liveness, provider);
  return {
    get live() {
      return live;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      live = false;
      provider.destroy();
      doc.destroy();
    },
  };
}
