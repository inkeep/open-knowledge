import { CC1_CONTRACT_VERSION, SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import {
  CC1_CHANNEL_BRAIN_OPEN,
  CC1_CHANNEL_DISK_ACK,
  CC1_DISK_ACK_PATH,
  type CC1AgentReplyPayload,
  CC1AgentReplyPayloadSchema,
  type CC1BrainOpenPayload,
  CC1BrainOpenPayloadSchema,
  type CC1ContentPayload,
  CC1ContentPayloadSchema,
  type CC1DerivedViewPayload,
  CC1DerivedViewPayloadSchema,
  CC1DiskAckPayloadSchema,
  type CC1ServerInfoPayload,
  CC1ServerInfoPayloadSchema,
  type DerivedViewChannel,
} from '@inkeep/openknowledge-core/schemas/cc1';
import type { z } from 'zod';
import { getBrainDataPath } from './brain-scope';

export { CC1_CHANNEL_DISK_ACK, CC1_CONTRACT_VERSION, type DerivedViewChannel, SYSTEM_DOC_NAME };

interface CC1DiskAckParsed {
  readonly documentPath: string;
  readonly sv: Uint8Array;
}

export function parseCC1DerivedView(payload: string): CC1DerivedViewPayload | null {
  return safeParseJson(payload, CC1DerivedViewPayloadSchema);
}

function parseCC1ServerInfo(payload: string): CC1ServerInfoPayload | null {
  return safeParseJson(payload, CC1ServerInfoPayloadSchema);
}

export function parseCC1DiskAck(payload: string): CC1DiskAckParsed | null {
  const validated = safeParseJson(payload, CC1DiskAckPayloadSchema);
  if (!validated) return null;
  try {
    return { documentPath: validated[CC1_DISK_ACK_PATH], sv: decodeStateVector(validated.sv) };
  } catch {
    return null;
  }
}

function decodeStateVector(svBase64: string): Uint8Array {
  const binary = atob(svBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

interface CC1StatelessHandlers {
  onServerInfo?: (payload: CC1ServerInfoPayload) => void;
  onDiskAck?: (parsed: CC1DiskAckParsed) => void;
  onDerivedView?: (payload: CC1DerivedViewPayload) => void;
  onAgentReply?: (payload: CC1AgentReplyPayload) => void;
  onContent?: (payload: CC1ContentPayload) => void;
  onBrainOpen?: (payload: CC1BrainOpenPayload | undefined) => void;
  onUnreadableBrainOpen?: (rawPayload: string) => void;
  onUnreadableFolderSync?: (rawPayload: string) => void;
  onUnknown?: (rawPayload: string) => void;
}

export function dispatchCC1Stateless(payload: string, handlers: CC1StatelessHandlers): void {
  const serverInfo = parseCC1ServerInfo(payload);
  if (serverInfo) {
    if (serverInfo.projectOpen === undefined && carriesField(payload, 'projectOpen'))
      handlers.onUnreadableBrainOpen?.(payload);
    if (serverInfo.folderSync === undefined && carriesField(payload, 'folderSync'))
      handlers.onUnreadableFolderSync?.(payload);
    handlers.onServerInfo?.(serverInfo);
    return;
  }
  const diskAck = parseCC1DiskAck(payload);
  if (diskAck) {
    handlers.onDiskAck?.(diskAck);
    return;
  }
  const derivedView = parseCC1DerivedView(payload);
  if (derivedView) {
    handlers.onDerivedView?.(derivedView);
    return;
  }
  const agentReply = safeParseJson(payload, CC1AgentReplyPayloadSchema);
  if (agentReply) {
    handlers.onAgentReply?.(agentReply);
    return;
  }
  const content = safeParseJson(payload, CC1ContentPayloadSchema);
  if (content) {
    handlers.onContent?.(content);
    return;
  }
  const brainOpen = safeParseJson(payload, CC1BrainOpenPayloadSchema);
  if (brainOpen) {
    handlers.onBrainOpen?.(brainOpen);
    return;
  }
  if (isBrainOpenMessage(payload)) {
    handlers.onUnreadableBrainOpen?.(payload);
    handlers.onBrainOpen?.(undefined);
    return;
  }
  handlers.onUnknown?.(payload);
}

function parsedObject(payload: string): object | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  return typeof parsed === 'object' && parsed !== null ? parsed : null;
}

function carriesField(payload: string, field: 'projectOpen' | 'folderSync'): boolean {
  const parsed = parsedObject(payload);
  return parsed !== null && Object.hasOwn(parsed, field);
}

function isBrainOpenMessage(payload: string): boolean {
  const parsed = parsedObject(payload);
  return parsed !== null && 'ch' in parsed && parsed.ch === CC1_CHANNEL_BRAIN_OPEN;
}

function safeParseJson<T extends z.ZodType>(payload: string, schema: T): z.infer<T> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  const result = schema.safeParse(parsed);
  return result.success ? result.data : null;
}

export function defaultCollabWsUrl(): string {
  if (typeof location === 'undefined') {
    return 'ws://localhost/collab';
  }
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${getBrainDataPath() ?? ''}/collab`;
}
