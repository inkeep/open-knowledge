import {
  AGENT_ICON_COLORS,
  colorFromSeed,
  displayNameFromClientName,
  iconFromClientName,
  isDesktopChatConnection,
} from '@inkeep/openknowledge-core';
import { toBroadcasterKey } from '../../../agent-id.ts';
import type { AgentPresenceBroadcaster } from '../../../agent-presence.ts';
import type { AgentSessionIdentity } from '../../../agent-sessions.ts';
import type { ExecWritePresence } from '../../../bash/exec-call.ts';
import { isWriterPresenceKey, writerPresenceKey } from '../../../identity/writer-presence-key.ts';
import type { StagedWriteFlash } from '../../../storage/providers.ts';
import { sanitizeClientName } from '../../agent-identity.ts';
import { type BrainCaller, isServerDerivedConnection } from './caller.ts';

export type AgentPresenceWriter = Pick<AgentPresenceBroadcaster, 'setPresence' | 'touchMode'>;

const UNLABELLED_ACTOR = 'agent-mcp';

export function callerPresenceKey(caller: BrainCaller): string {
  if (caller.writer !== undefined) return writerPresenceKey(caller.writer);
  return toBroadcasterKey(
    caller.connectionId ?? `${caller.actor}-${caller.onBehalfOf ?? 'anonymous'}`,
  );
}

export function inServerDerivedPresenceNamespace(key: string): boolean {
  return isServerDerivedConnection(key.replace(/^agent-/, '')) || isWriterPresenceKey(key);
}

function callerAgentName(caller: BrainCaller, clientName: string | undefined) {
  const cleanName = sanitizeClientName(clientName, '');
  if (caller.writer !== undefined) return caller.writer.sessionName ?? (cleanName || undefined);
  if (cleanName) return cleanName;
  if (caller.actor === UNLABELLED_ACTOR) return undefined;
  return caller.actor.slice('agent-'.length);
}

interface WriteInFlight {
  doc: string;
  readonly publish: (documentName: string) => void;
}

const writesInFlight = new WeakMap<AgentPresenceWriter, Map<string, WriteInFlight[]>>();

function inFlight(writer: AgentPresenceWriter): Map<string, WriteInFlight[]> {
  const writes = writesInFlight.get(writer) ?? new Map<string, WriteInFlight[]>();
  writesInFlight.set(writer, writes);
  return writes;
}

export function agentWritePresence(
  writer: AgentPresenceWriter,
  agentId: string,
  agent: {
    readonly displayName: string;
    readonly clientName?: string;
    readonly colorSeed?: string | undefined;
    readonly threadId?: string | undefined;
  },
  principalId: string | undefined,
  keyOrigin: 'sent' | 'identity' = 'sent',
): ExecWritePresence {
  const icon = iconFromClientName(agent.clientName);
  const color = AGENT_ICON_COLORS[icon] ?? colorFromSeed(agent.colorSeed ?? agentId);
  const writes = inFlight(writer);
  const publish = (documentName: string) => {
    const now = Date.now();
    writer.setPresence(
      agentId,
      {
        displayName: agent.displayName,
        icon,
        color,
        currentDoc: documentName,
        mode: 'writing',
        ts: now,
        docTs: now,
        ...(principalId === undefined ? {} : { principalId }),
        ...(agent.threadId === undefined ? {} : { threadId: agent.threadId }),
      },
      keyOrigin,
    );
  };
  let mine: WriteInFlight | undefined;
  return {
    writing: (documentName) => {
      if (mine === undefined) {
        mine = { doc: documentName, publish };
        writes.set(agentId, [...(writes.get(agentId) ?? []), mine]);
      } else mine.doc = documentName;
      publish(documentName);
    },
    settled: () => {
      if (mine !== undefined) {
        const settling = mine;
        mine = undefined;
        const left = (writes.get(agentId) ?? []).filter((write) => write !== settling);
        const latest = left.at(-1);
        if (latest !== undefined) {
          writes.set(agentId, left);
          latest.publish(latest.doc);
          return;
        }
        writes.delete(agentId);
      }
      writer.touchMode(agentId, 'idle');
    },
  };
}

export function callerChatThread(caller: BrainCaller): string | undefined {
  const writer = caller.writer;
  if (writer === undefined || !isDesktopChatConnection(writer.connectionType ?? undefined))
    return undefined;
  return writer.sessionId ?? undefined;
}

export function callerWriteFlash(caller: BrainCaller): StagedWriteFlash {
  const principalId = caller.onBehalfOf ?? undefined;
  const threadId = callerChatThread(caller);
  return {
    agentId: callerPresenceKey(caller),
    ...(threadId === undefined ? {} : { threadId }),
    ...(principalId === undefined ? {} : { principalId }),
  };
}

export function callerSessionIdentity(
  caller: BrainCaller,
  clientName: string | undefined,
): AgentSessionIdentity {
  const name = callerAgentName(caller, clientName);
  return {
    displayName: displayNameFromClientName(name),
    colorSeed: callerPresenceKey(caller),
    ...(name === undefined ? {} : { clientName: name }),
    ...(caller.onBehalfOf == null ? {} : { principalId: caller.onBehalfOf }),
  };
}

export function callerWritePresence(
  writer: AgentPresenceWriter,
  caller: BrainCaller,
  clientName: string | undefined,
): ExecWritePresence {
  const identity = callerSessionIdentity(caller, clientName);
  const threadId = callerChatThread(caller);
  return agentWritePresence(
    writer,
    callerPresenceKey(caller),
    threadId === undefined ? identity : { ...identity, threadId },
    identity.principalId,
    caller.writer !== undefined ||
      caller.connectionId === undefined ||
      caller.derivedConnection === true
      ? 'identity'
      : 'sent',
  );
}
