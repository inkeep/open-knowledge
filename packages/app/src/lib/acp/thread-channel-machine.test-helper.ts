import type { ThreadAttachmentCapabilities } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ThreadChannelEvent,
  ThreadChannelEventKind,
  ThreadChannelState,
  ThreadChannelStateKind,
} from './thread-channel-machine';

export const EARLIER_CAPABILITIES: ThreadAttachmentCapabilities = {
  pathOnly: true,
  maxFrameBytes: 65_536,
};

export const ADVERTISED_CAPABILITIES: ThreadAttachmentCapabilities = {
  pathOnly: true,
  maxFrameBytes: 1_048_576,
  sendAcknowledgements: true,
};

export const STATES: Record<ThreadChannelStateKind, ThreadChannelState> = {
  idle: { kind: 'idle', generation: 3 },
  connecting: { kind: 'connecting', generation: 3, failures: 2 },
  handshaking: { kind: 'handshaking', generation: 3 },
  ready: { kind: 'ready', generation: 3, capabilities: EARLIER_CAPABILITIES },
  'waiting-to-reconnect': {
    kind: 'waiting-to-reconnect',
    generation: 3,
    failures: 2,
    delayMs: 1_000,
  },
};

export const EVENTS: Record<ThreadChannelEventKind, ThreadChannelEvent> = {
  'socket-created': { kind: 'socket-created', hurried: false },
  'socket-failed': { kind: 'socket-failed' },
  'socket-opened': { kind: 'socket-opened' },
  'roster-received': { kind: 'roster-received', capabilities: ADVERTISED_CAPABILITIES },
  'socket-closed': { kind: 'socket-closed' },
  stopped: { kind: 'stopped' },
};
