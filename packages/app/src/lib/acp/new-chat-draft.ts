import {
  type ThreadClientFrame,
  UNCLAIMED_AGENT_LIFETIME_MS,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ChatAttachmentRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import { newChatSettingsFor, newChatSettingsToSend } from './held-new-chat-settings';

export interface ChatAgentRef {
  readonly source: 'registry' | 'custom';
  readonly id: string;
}

export interface NewChatDraftChannel {
  readonly takesIntents: () => Promise<boolean>;
  readonly isReady: () => boolean;
  readonly send: (
    frame: Extract<ThreadClientFrame, { op: 'intent' | 'intent_withdraw' }>,
  ) => boolean;
}

type AttachmentChannel = NonNullable<NonNullable<Window['okDesktop']>['chatAttachments']>;

export type IntentTicket = object;

interface IntentSend {
  readonly agentKey: string;
  outsideComposer: boolean;
  sent: Promise<void>;
}

interface WantedIntent {
  readonly agent: ChatAgentRef;
  at: number;
  readonly outsideComposer: boolean;
}

interface DraftFolder {
  readonly id: Promise<string>;
  readonly madeAt: number;
  resolvedId: string | null;
  composerStaged: boolean;
}

const FOLDER_MAX_AGE_MS = 12 * 60 * 60 * 1000;

function keyOf(agent: ChatAgentRef): string {
  return `${agent.source}:${agent.id}`;
}

function attachmentChannel(): AttachmentChannel | undefined {
  return typeof window === 'undefined' ? undefined : window.okDesktop?.chatAttachments;
}

export class FolderUnavailableError extends Error {
  readonly reason: ChatAttachmentRefusal | 'unavailable';
  constructor(reason: ChatAttachmentRefusal | 'unavailable') {
    super('the attachment folder of the new chat is unavailable');
    this.reason = reason;
    this.name = 'FolderUnavailableError';
  }
}

export class NewChatDraft {
  private readonly channel: NewChatDraftChannel;
  private wanted: WantedIntent | null = null;
  private followed: string | null = null;
  private folder: DraftFolder | null = null;
  private signalled = false;
  private generation = 0;
  private sending: IntentSend | null = null;

  constructor(channel: NewChatDraftChannel) {
    this.channel = channel;
  }

  signal(agent: ChatAgentRef): Promise<void> {
    return this.signalWanted({ agent, at: Date.now(), outsideComposer: false });
  }

  startOutsideComposer(agent: ChatAgentRef): IntentTicket | null {
    const agentKey = keyOf(agent);
    const wanted = this.wanted;
    const held = this.signalled && this.liveIntent() !== null;
    if (
      wanted !== null &&
      keyOf(wanted.agent) === agentKey &&
      (held || this.sending?.agentKey === agentKey)
    )
      return null;
    const outside = { agent, at: Date.now(), outsideComposer: true };
    void this.signalWanted(outside).catch(() => {});
    return outside;
  }

  releaseIntent(ticket: IntentTicket): void {
    if (this.wanted === ticket) this.withdraw();
  }

  private signalWanted(wanted: WantedIntent): Promise<void> {
    this.wanted = wanted;
    const agentKey = keyOf(wanted.agent);
    const joined = this.sending;
    if (joined?.agentKey === agentKey) {
      if (!wanted.outsideComposer) joined.outsideComposer = false;
      return joined.sent;
    }
    const generation = ++this.generation;
    const send: IntentSend = {
      agentKey,
      outsideComposer: wanted.outsideComposer,
      sent: Promise.resolve(),
    };
    send.sent = this.sendIntent(wanted.agent, generation, send).finally(() => {
      if (this.sending === send) this.sending = null;
    });
    this.sending = send;
    return send.sent;
  }

  follow(agent: ChatAgentRef | null, settingsKey: string | null): void {
    const followed = agent === null ? null : `${keyOf(agent)} ${settingsKey}`;
    if (followed === this.followed) return;
    this.followed = followed;
    if (agent === null) {
      if (this.wanted !== null || this.signalled) this.withdraw();
      return;
    }
    const live = this.liveIntent();
    if (live === null) return;
    this.sending = null;
    void this.signalWanted({ agent, at: live.at, outsideComposer: false }).catch(() => {});
  }

  withdraw(): void {
    this.wanted = null;
    this.generation += 1;
    this.sending = null;
    const folder = this.folder;
    if (folder !== null && !folder.composerStaged) {
      this.folder = null;
      this.discard(folder);
    }
    if (!this.signalled) return;
    this.signalled = false;
    this.channel.send({ op: 'intent_withdraw' });
  }

  channelClosed(): void {
    this.signalled = false;
  }

  channelReady(): void {
    const live = this.liveIntent();
    if (live === null || this.sending !== null) return;
    void this.signalWanted(live).catch(() => {});
  }

  composerHoldsFolder(): boolean {
    return this.currentFolder()?.composerStaged === true;
  }

  composerFolder(): Promise<string> {
    const shared = this.currentFolder();
    if (shared?.composerStaged === true) {
      const bridge = attachmentChannel();
      return bridge === undefined
        ? Promise.reject(new FolderUnavailableError('unavailable'))
        : createFolder(bridge);
    }
    const folder = shared ?? this.makeFolder();
    if (folder === null) return Promise.reject(new FolderUnavailableError('unavailable'));
    folder.composerStaged = true;
    return folder.id;
  }

  release(draftId: string, sent: boolean): boolean {
    const folder = this.folder;
    if (folder === null || folder.resolvedId !== draftId) return false;
    this.folder = null;
    if (!sent) this.discardId(draftId);
    return true;
  }

  folderForCreate(
    agent: ChatAgentRef,
    chosenDraftId: string | undefined,
  ): string | undefined | Promise<string | undefined> {
    const sending = this.sending;
    const awaited =
      sending !== null && sending.agentKey === keyOf(agent) && this.channel.isReady()
        ? sending.sent
        : null;
    if (awaited === null) {
      this.generation += 1;
      this.sending = null;
    }
    this.wanted = null;
    this.signalled = false;
    if (
      awaited === null &&
      this.folder === null &&
      (chosenDraftId !== undefined || attachmentChannel() === undefined)
    )
      return chosenDraftId;
    return this.takeFolder(awaited, chosenDraftId);
  }

  private async takeFolder(
    awaited: Promise<void> | null,
    chosenDraftId: string | undefined,
  ): Promise<string | undefined> {
    await awaited?.catch(() => {});
    const folder = this.folder;
    let attachmentDraftId = chosenDraftId;
    if (folder !== null && !folder.composerStaged) {
      this.folder = null;
      const id = await folder.id.catch(() => undefined);
      if (attachmentDraftId === undefined) attachmentDraftId = id;
      else if (id !== undefined && id !== attachmentDraftId) this.discardId(id);
    }
    return attachmentDraftId ?? (await this.freshFolderId());
  }

  private async sendIntent(
    agent: ChatAgentRef,
    generation: number,
    send: IntentSend,
  ): Promise<void> {
    const settings = newChatSettingsFor(agent.id);
    if (!(await this.channel.takesIntents())) return;
    if (generation !== this.generation) return;
    const bridge = attachmentChannel();
    let attachmentDraftId: string | undefined;
    if (bridge !== undefined) {
      attachmentDraftId = await this.ensureFolder()?.id.catch(() => undefined);
      if (attachmentDraftId === undefined) return;
    }
    const newChatSettings = newChatSettingsToSend(await settings);
    if (generation !== this.generation) return;
    if (send.outsideComposer && this.composerHoldsFolder()) return;
    const delivered = this.channel.send({
      op: 'intent',
      agent: { source: agent.source, id: agent.id },
      ...(attachmentDraftId === undefined ? {} : { attachmentDraftId }),
      ...(newChatSettings === undefined ? {} : { newChatSettings }),
    });
    if (!delivered) return;
    this.signalled = true;
    const wanted = this.wanted;
    if (wanted !== null && keyOf(wanted.agent) === send.agentKey) wanted.at = Date.now();
  }

  private liveIntent(): WantedIntent | null {
    const wanted = this.wanted;
    return wanted !== null && Date.now() - wanted.at < UNCLAIMED_AGENT_LIFETIME_MS ? wanted : null;
  }

  private ensureFolder(): DraftFolder | null {
    return this.currentFolder() ?? this.makeFolder();
  }

  private currentFolder(): DraftFolder | null {
    const folder = this.folder;
    if (folder === null) return null;
    if (!folder.composerStaged && Date.now() - folder.madeAt >= FOLDER_MAX_AGE_MS) {
      this.folder = null;
      this.discard(folder);
      return null;
    }
    return folder;
  }

  private makeFolder(): DraftFolder | null {
    const bridge = attachmentChannel();
    if (bridge === undefined) return null;
    const id = createFolder(bridge);
    const folder: DraftFolder = { id, madeAt: Date.now(), resolvedId: null, composerStaged: false };
    this.folder = folder;
    id.then(
      (resolved) => {
        folder.resolvedId = resolved;
      },
      () => {
        if (this.folder === folder) this.folder = null;
      },
    );
    return folder;
  }

  private async freshFolderId(): Promise<string | undefined> {
    const bridge = attachmentChannel();
    if (bridge === undefined) return undefined;
    try {
      return await createFolder(bridge);
    } catch (error) {
      console.warn('[chat-attachments] thread folder unavailable', {
        kind: error instanceof FolderUnavailableError ? error.reason : 'unavailable',
      });
      return undefined;
    }
  }

  private discard(folder: DraftFolder): void {
    void folder.id.then(
      (id) => this.discardId(id),
      () => {},
    );
  }

  private discardId(draftId: string): void {
    void attachmentChannel()
      ?.dispatch({ kind: 'discard', draftId })
      .catch(() => {
        console.warn('[chat-attachments] unused thread folder was not removed');
      });
  }
}

async function createFolder(bridge: AttachmentChannel): Promise<string> {
  const draft = await bridge.dispatch({ kind: 'create' }).catch(() => null);
  if (draft?.ok === true && draft.kind === 'create') return draft.draftId;
  throw new FolderUnavailableError(draft?.ok === false ? draft.reason : 'unavailable');
}
