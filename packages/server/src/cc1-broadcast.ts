import type { Hocuspocus } from '@hocuspocus/server';
import {
  CC1_CONTRACT_VERSION,
  isManagedArtifactDocName,
  isReservedForUserTree,
  isStoredFileSessionName,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core/constants/cc1';
import { isExcalidrawDocFile, isMermaidDocFile } from '@inkeep/openknowledge-core/constants/upload';
import {
  type BrainOpenPhase,
  CC1_CHANNEL_AGENT_REPLY,
  CC1_CHANNEL_BRAIN_OPEN,
  CC1_CHANNEL_CONTENT,
  CC1_CHANNEL_DISK_ACK,
  CC1_CHANNEL_SERVER_INFO,
  CC1_MAX_CONTENT_DOCS,
  CC1_MAX_SCOPED_DIRECTORIES,
  CC1AgentReplyPayloadSchema,
  CC1BrainOpenPayloadSchema,
  CC1ContentPayloadSchema,
  CC1DerivedViewPayloadSchema,
  CC1DiskAckPayloadSchema,
  CC1ServerInfoPayloadSchema,
  type DerivedViewChannel,
  type KnownFolderSync,
} from '@inkeep/openknowledge-core/schemas/cc1';
import { isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';
import type { DocExtensions } from './doc-extensions.ts';
import {
  incrementCC1Broadcast,
  incrementCC1BroadcastDrop,
  setCC1LastSeq,
  setCC1SubscriberCount,
} from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

export const CC1_DEBOUNCE_MS = 100;

const CONTENT_SIGNAL_INTERVAL_MS = 1_000;

const MAX_DISK_ACK_SVS = 1000;

interface CC1PrincipalAudience {
  readonly principalId: string;
}

interface CC1PrincipalSetAudience {
  readonly principalIds: ReadonlySet<string>;
}

export type CC1Audience = CC1PrincipalAudience | CC1PrincipalSetAudience;

export interface ServerInfoFields {
  readonly currentBranch?: string | undefined;
  readonly projectOpen?: BrainOpenPhase | undefined;
  readonly folderSync?: KnownFolderSync | undefined;
}

export interface CC1AgentReply {
  readonly threadId: string;
  readonly title: string | null;
  readonly agentName: string | null;
}

export type PersonalDerivedViewChannel = Extract<DerivedViewChannel, 'notifications'>;

export type BrainDerivedViewChannel = Exclude<DerivedViewChannel, PersonalDerivedViewChannel>;

function subscriberPrincipal(subscriber: { readonly context: unknown }): string | undefined {
  const principalId = (subscriber.context as { principalId?: unknown } | undefined)?.principalId;
  return typeof principalId === 'string' ? principalId : undefined;
}

function audienceAdmits(audience: CC1Audience, principalId: string | undefined): boolean {
  if (principalId === undefined) return false;
  return 'principalId' in audience
    ? principalId === audience.principalId
    : audience.principalIds.has(principalId);
}

export interface CC1SignalScope {
  readonly dirs: readonly string[];
}

export function directoryScopeOf(entryPaths: readonly string[]): CC1SignalScope {
  return {
    dirs: [
      ...new Set(
        entryPaths.map((path) => {
          const trimmed = path.replace(/\/+$/, '');
          const slash = trimmed.lastIndexOf('/');
          return slash < 0 ? '' : trimmed.slice(0, slash);
        }),
      ),
    ],
  };
}

export function skillBundleScopeOf(documentNames: readonly string[]): CC1SignalScope | undefined {
  const skillFiles = documentNames.filter(isProjectSkillBundlePath);
  return skillFiles.length === 0 ? undefined : directoryScopeOf(skillFiles);
}

export { CC1_CONTRACT_VERSION, SYSTEM_DOC_NAME };

export type DocumentKindFacts = Pick<
  DocExtensions,
  'isRegisteredMarkdownDocName' | 'namesEditableTextDocument'
>;

export function isSystemDoc(documentName: string): boolean {
  return documentName === SYSTEM_DOC_NAME;
}

export function isManagedArtifactDoc(documentName: string): boolean {
  return isManagedArtifactDocName(documentName);
}

export function isMermaidDoc(documentName: string): boolean {
  return isMermaidDocFile(documentName);
}

export function isExcalidrawDoc(documentName: string): boolean {
  return isExcalidrawDocFile(documentName);
}

export function isEditableTextDoc(docExtensions: DocumentKindFacts, documentName: string): boolean {
  return docExtensions.namesEditableTextDocument(documentName);
}

export function isStoredFileSessionDoc(documentName: string): boolean {
  return isStoredFileSessionName(documentName);
}

export function isTextOnlyDoc(docExtensions: DocumentKindFacts, documentName: string): boolean {
  if (isStoredFileSessionDoc(documentName)) return true;
  if (docExtensions.isRegisteredMarkdownDocName(documentName)) return false;
  return (
    isMermaidDoc(documentName) ||
    isExcalidrawDoc(documentName) ||
    isEditableTextDoc(docExtensions, documentName)
  );
}

export { isReservedForUserTree };

export function isLinkIndexExcludedDoc(documentName: string): boolean {
  return isSystemDoc(documentName) || isStoredFileSessionDoc(documentName);
}

export function isLinkSourceExcludedDoc(
  docExtensions: DocumentKindFacts,
  documentName: string,
): boolean {
  return isSystemDoc(documentName) || isTextOnlyDoc(docExtensions, documentName);
}

export function isPersistenceExcludedDoc(
  docExtensions: DocumentKindFacts,
  documentName: string,
): boolean {
  return (
    isSystemDoc(documentName) ||
    isManagedArtifactDoc(documentName) ||
    isTextOnlyDoc(docExtensions, documentName)
  );
}

export class CC1Broadcaster {
  private readonly hocuspocus: Hocuspocus;
  private readonly seqs = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly scopes = new Map<string, Set<string> | null>();
  private readonly log = getLogger('cc1');
  private warnedMissing = false;
  private readonly latestDiskAckSVs = new Map<string, Uint8Array>();
  private contentTimer: ReturnType<typeof setTimeout> | null = null;
  private contentDocs: Set<string> | null = new Set();
  private contentEmittedAt = Number.NEGATIVE_INFINITY;

  constructor(hocuspocus: Hocuspocus) {
    this.hocuspocus = hocuspocus;
  }

  signal(channel: BrainDerivedViewChannel, audience?: CC1Audience, scope?: CC1SignalScope): void {
    this.schedule(channel, audience, scope);
  }

  signalPeople(channel: PersonalDerivedViewChannel, audience: CC1Audience): void {
    this.schedule(channel, audience, undefined);
  }

  private schedule(
    channel: DerivedViewChannel,
    audience: CC1Audience | undefined,
    scope: CC1SignalScope | undefined,
  ): void {
    const audienceKey =
      audience === undefined
        ? '*'
        : 'principalId' in audience
          ? `one:${JSON.stringify(audience.principalId)}`
          : `set:${JSON.stringify([...audience.principalIds].sort())}`;
    const timerKey = `${channel}\u0000${audienceKey}`;
    const globalKey = `${channel}\u0000*`;
    if (audience === undefined) {
      for (const [key, timer] of this.timers) {
        if (key.startsWith(`${channel}\u0000`)) {
          clearTimeout(timer);
          this.timers.delete(key);
          if (key !== timerKey) this.mergeScope(timerKey, this.scopes.get(key));
          if (key !== timerKey) this.scopes.delete(key);
        }
      }
    } else if (this.timers.has(globalKey)) {
      this.mergeScope(globalKey, scope === undefined || scope.dirs.length === 0 ? null : scope);
      return;
    }
    this.mergeScope(timerKey, scope === undefined || scope.dirs.length === 0 ? null : scope);
    const existing = this.timers.get(timerKey);
    if (existing !== undefined) {
      clearTimeout(existing);
    }

    this.timers.set(
      timerKey,
      setTimeout(() => {
        this.timers.delete(timerKey);
        const pending = this.scopes.get(timerKey);
        this.scopes.delete(timerKey);
        this.broadcast(
          channel,
          audience,
          pending === undefined || pending === null ? undefined : [...pending],
        );
      }, CC1_DEBOUNCE_MS),
    );
  }

  private mergeScope(
    timerKey: string,
    scope: CC1SignalScope | Set<string> | null | undefined,
  ): void {
    if (scope === undefined) return;
    const existing = this.scopes.get(timerKey);
    if (existing === null) return;
    if (scope === null) {
      this.scopes.set(timerKey, null);
      return;
    }
    const merged = existing ?? new Set<string>();
    for (const dir of scope instanceof Set ? scope : scope.dirs) merged.add(dir);
    this.scopes.set(timerKey, merged.size > CC1_MAX_SCOPED_DIRECTORIES ? null : merged);
  }

  private broadcast(
    channel: DerivedViewChannel,
    audience?: CC1Audience,
    dirs?: readonly string[],
  ): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn(
            {},
            `[cc1] __system__ document not found — broadcasts will be dropped until it is materialized`,
          );
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }

      const seq = (this.seqs.get(channel) ?? 0) + 1;
      this.seqs.set(channel, seq);

      const payload = CC1DerivedViewPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: channel,
        seq,
        ...(dirs === undefined ? {} : { dirs: [...dirs].sort() }),
      });

      doc.broadcastStateless(
        JSON.stringify(payload),
        audience === undefined
          ? undefined
          : (connection) => audienceAdmits(audience, subscriberPrincipal(connection)),
      );

      incrementCC1Broadcast();
      setCC1LastSeq(channel, seq);
      setCC1SubscriberCount(doc.getConnectionsCount());
    } catch (err) {
      this.log.error({ err, channel }, '[cc1] broadcast failed');
    }
  }

  emitServerInfo(serverInstanceId: string, fields: ServerInfoFields = {}): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitServerInfo — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      const payload = CC1ServerInfoPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_SERVER_INFO,
        seq: 0,
        serverInstanceId,
        ...(fields.currentBranch === undefined ? {} : { currentBranch: fields.currentBranch }),
        ...(fields.projectOpen === undefined ? {} : { projectOpen: fields.projectOpen }),
        ...(fields.folderSync === undefined ? {} : { folderSync: fields.folderSync }),
      });
      doc.broadcastStateless(JSON.stringify(payload));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_SERVER_INFO, 0);
    } catch (err) {
      this.log.error({ err }, '[cc1] emitServerInfo failed');
    }
  }

  emitProjectOpen(phase: BrainOpenPhase): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitProjectOpen — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_BRAIN_OPEN) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_BRAIN_OPEN, seq);
      const payload = CC1BrainOpenPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_BRAIN_OPEN,
        seq,
        ...phase,
      });
      doc.broadcastStateless(JSON.stringify(payload));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_BRAIN_OPEN, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] emitProjectOpen failed');
    }
  }

  restoreDiskAck(docName: string, sv: Uint8Array): void {
    if (this.latestDiskAckSVs.has(docName)) return;
    this.emitDiskAck(docName, sv);
  }

  emitDiskAck(docName: string, sv: Uint8Array): void {
    this.latestDiskAckSVs.delete(docName);
    this.latestDiskAckSVs.set(docName, sv);
    if (this.latestDiskAckSVs.size > MAX_DISK_ACK_SVS) {
      const oldest = this.latestDiskAckSVs.keys().next().value;
      if (oldest !== undefined) {
        this.latestDiskAckSVs.delete(oldest);
      }
    }
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        if (!this.warnedMissing) {
          this.log.warn({}, `[cc1] __system__ document not found at emitDiskAck — dropped`);
          this.warnedMissing = true;
        }
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_DISK_ACK) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_DISK_ACK, seq);
      const payload = CC1DiskAckPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_DISK_ACK,
        seq,
        docName,
        sv: Buffer.from(sv).toString('base64'),
      });
      doc.broadcastStateless(JSON.stringify(payload));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_DISK_ACK, seq);
    } catch (err) {
      this.log.error({ err, docName }, '[cc1] emitDiskAck failed');
    }
  }

  emitAgentReply(reply: CC1AgentReply, audience: CC1Audience): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_AGENT_REPLY) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_AGENT_REPLY, seq);
      const payload = CC1AgentReplyPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_AGENT_REPLY,
        seq,
        threadId: reply.threadId,
        title: reply.title,
        agentName: reply.agentName,
      });
      doc.broadcastStateless(JSON.stringify(payload), (connection) =>
        audienceAdmits(audience, subscriberPrincipal(connection)),
      );
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_AGENT_REPLY, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] agent reply signal failed');
    }
  }

  noteContentChanged(docName: string): void {
    if (isReservedForUserTree(docName)) return;
    if (this.contentDocs !== null) {
      this.contentDocs.add(docName);
      if (this.contentDocs.size > CC1_MAX_CONTENT_DOCS) this.contentDocs = null;
    }
    if (this.contentTimer !== null) return;
    const delay = Math.max(
      CC1_DEBOUNCE_MS,
      this.contentEmittedAt + CONTENT_SIGNAL_INTERVAL_MS - Date.now(),
    );
    this.contentTimer = setTimeout(() => {
      this.contentTimer = null;
      const docs = this.contentDocs;
      this.contentDocs = new Set();
      this.contentEmittedAt = Date.now();
      this.emitContent(docs === null ? undefined : [...docs].sort());
    }, delay);
  }

  private emitContent(docs: readonly string[] | undefined): void {
    try {
      const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
      if (!doc) {
        incrementCC1BroadcastDrop();
        return;
      }
      const seq = (this.seqs.get(CC1_CHANNEL_CONTENT) ?? 0) + 1;
      this.seqs.set(CC1_CHANNEL_CONTENT, seq);
      const payload = CC1ContentPayloadSchema.parse({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_CONTENT,
        seq,
        ...(docs === undefined ? {} : { docs }),
      });
      doc.broadcastStateless(JSON.stringify(payload));
      incrementCC1Broadcast();
      setCC1LastSeq(CC1_CHANNEL_CONTENT, seq);
    } catch (err) {
      this.log.error({ err }, '[cc1] content signal failed');
    }
  }

  getLatestDiskAckSVsAsBase64(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [docName, sv] of this.latestDiskAckSVs) {
      out[docName] = Buffer.from(sv).toString('base64');
    }
    return out;
  }

  get subscriberCount(): number {
    const doc = this.hocuspocus.documents.get(SYSTEM_DOC_NAME);
    return doc ? doc.getConnectionsCount() : 0;
  }

  destroy(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.scopes.clear();
    if (this.contentTimer !== null) clearTimeout(this.contentTimer);
    this.contentTimer = null;
  }
}
