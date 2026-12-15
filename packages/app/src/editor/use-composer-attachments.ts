import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ChatAttachmentRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import { plural } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  type AttachmentRefusal,
  type AttachmentSurface,
  attachmentBudgetKb,
  describeAttachmentRefusals,
  describeImageError,
  embeddedAttachmentBytes,
  fileToAttachment,
  isAttachmentRefusal,
  logAttachmentRejection,
  MAX_TOTAL_ATTACHMENT_BYTES,
  rejectedPart,
  totalEmbeddedAttachmentBytes,
} from '@/lib/acp/image-attachment';
import { FolderUnavailableError, type NewChatDraft } from '@/lib/acp/new-chat-draft';
import { getCloudBrain } from '@/lib/brain-capabilities';

type StagingFailure = 'protected' | 'source-unresponsive' | 'read-failed' | 'stage-failed';

const STAGING_FAILURE_OF_REFUSAL = {
  'invalid-request': 'stage-failed',
  cancelled: 'stage-failed',
  'storage-failed': 'stage-failed',
  'unsafe-path': 'stage-failed',
  'not-allowed': 'stage-failed',
  unreadable: 'read-failed',
  unresponsive: 'source-unresponsive',
  protected: 'protected',
} as const satisfies Record<ChatAttachmentRefusal, StagingFailure>;

const EXPECTED_STAGING_FAILURES = {
  protected: true,
  'source-unresponsive': true,
  'read-failed': false,
  'stage-failed': false,
} as const satisfies Record<StagingFailure, boolean>;

const DRAFT_UNTOUCHED_BY_FAILURE = {
  protected: true,
  'source-unresponsive': true,
  'read-failed': false,
  'stage-failed': false,
} as const satisfies Record<StagingFailure, boolean>;

class AttachmentStagingRefusal extends Error {
  readonly failure: StagingFailure;
  constructor(failure: StagingFailure) {
    super(failure);
    this.failure = failure;
  }
}

function stagingFailureOf(error: unknown): StagingFailure {
  return error instanceof AttachmentStagingRefusal ? error.failure : 'read-failed';
}

function logStagingFailure(kind: StagingFailure): void {
  if (EXPECTED_STAGING_FAILURES[kind])
    console.warn('[acp-attachment] preparation refused', { kind });
  else console.error('[acp-attachment] preparation failed', { kind });
}

async function readStagedBytes(file: File): Promise<Uint8Array> {
  const buffer = await file.arrayBuffer().catch((error: unknown) => {
    if (
      (error instanceof DOMException || error instanceof Error) &&
      (error.name === 'NotReadableError' ||
        error.name === 'NotFoundError' ||
        error.name === 'SecurityError' ||
        error.name === 'AbortError')
    )
      throw new AttachmentStagingRefusal('read-failed');
    throw error;
  });
  return new Uint8Array(buffer);
}

export type UseComposerAttachmentsOptions = {
  readonly absPathOf?: (file: File) => string | null;
  readonly workspaceContentDir?: string;
  readonly pathSeparator?: '/' | '\\';
  readonly onError: (message: string, phase?: 'preparation') => void;
  readonly surface?: AttachmentSurface;
  readonly newChatFolder?: Pick<NewChatDraft, 'composerFolder' | 'release'>;
} & (
  | { readonly threadId?: undefined; readonly threadDraftId?: undefined }
  | { readonly threadId: string; readonly threadDraftId?: string }
);

interface ComposerPendingUpload {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}

export type RefusedComposerAttachment = {
  readonly id: string;
  readonly name: string;
  readonly reason: string;
};

export interface ComposerAttachments {
  readonly refusedAttachments: readonly RefusedComposerAttachment[];
  readonly removeRefused: (id: string) => void;
  readonly fileOfRefused: (id: string) => File | undefined;
  readonly prepareToSend: () => Promise<readonly AttachmentPart[] | null>;
  readonly prepareSubmission: () => Promise<{
    readonly attachments: readonly AttachmentPart[];
    readonly attachmentDraftId: string | undefined;
  } | null>;
  readonly clearSent: (submitted?: readonly AttachmentPart[]) => void;
  readonly pendingAttachments: readonly AttachmentPart[];
  readonly pendingUploads: readonly ComposerPendingUpload[];
  readonly ingestFiles: (files: readonly File[], signal?: AbortSignal) => Promise<void>;
  readonly removeAt: (index: number) => void;
  readonly clear: () => void;
  readonly takeDraftId: () => string | undefined;
  readonly appendParts: (parts: readonly AttachmentPart[]) => void;
  readonly getAttachments: () => readonly AttachmentPart[];
  readonly filesOf: (parts: readonly AttachmentPart[]) => readonly File[];
}

export function useComposerAttachments(
  options: UseComposerAttachmentsOptions,
): ComposerAttachments {
  const { t } = useLingui();
  const [pendingAttachments, setPendingAttachments] = useState<readonly AttachmentPart[]>([]);
  const [pendingUploads, setPendingUploads] = useState<readonly ComposerPendingUpload[]>([]);
  const [refusedAttachments, setRefusedAttachments] = useState<
    readonly RefusedComposerAttachment[]
  >([]);
  const attachmentsRef = useRef<readonly AttachmentPart[]>(pendingAttachments);
  const generationRef = useRef(0);
  const draftRef = useRef<Promise<string> | null>(null);
  const draftIdRef = useRef<string | undefined>(undefined);
  const transferredRef = useRef(false);
  const stagedFiles = useRef(new WeakMap<AttachmentPart, File>());
  const sourceFiles = useRef(new WeakMap<AttachmentPart, File>());
  const refusedFiles = useRef(new Map<string, File>());
  const activePreparations = useRef(0);
  const preparedDraftId = useRef<{ readonly id: string | undefined } | null>(null);
  const stagedPaths = useRef(new WeakMap<Promise<string>, Set<string>>());
  const unverifiedDrafts = useRef(new WeakSet<Promise<string>>());
  const stagingWrites = useRef(new WeakMap<Promise<string>, number>());

  const releaseNewChatDraft = (draftId: string | undefined, sent: boolean): boolean =>
    draftId !== undefined && options.newChatFolder?.release(draftId, sent) === true;

  const discardDraft = (threadId: string | undefined): void => {
    const draft = draftRef.current;
    const bridge = window.okDesktop?.chatAttachments;
    if (
      draft !== null &&
      bridge !== undefined &&
      !transferredRef.current &&
      threadId === undefined
    ) {
      void draft
        .then((draftId) =>
          releaseNewChatDraft(draftId, false)
            ? undefined
            : bridge.dispatch({ kind: 'discard', draftId }),
        )
        .catch(() => {
          console.warn('[chat-attachments] discard unavailable');
        });
    }
    draftRef.current = null;
    draftIdRef.current = undefined;
    transferredRef.current = false;
    stagedFiles.current = new WeakMap();
    preparedDraftId.current = null;
  };

  const ownerRef = useRef(options.threadId);
  const discardAtEffectBoundary = useEffectEvent(discardDraft);
  const releaseAtUnmount = useEffectEvent(() => {
    const draft = draftRef.current;
    if (draft === null || transferredRef.current || options.threadId !== undefined) return;
    void draft.then((draftId) => releaseNewChatDraft(draftId, false)).catch(() => {});
  });

  useEffect(() => () => releaseAtUnmount(), []);

  useEffect(() => {
    const threadId = options.threadId;
    if (ownerRef.current !== threadId) {
      generationRef.current += 1;
      discardAtEffectBoundary(ownerRef.current);
      ownerRef.current = threadId;
      attachmentsRef.current = [];
      setPendingAttachments([]);
      setPendingUploads([]);
      refusedFiles.current.clear();
      setRefusedAttachments([]);
    }
  }, [options.threadId]);

  const createDraft = (): Promise<string> => {
    const bridge = window.okDesktop?.chatAttachments;
    if (bridge === undefined) throw new Error('staging-unavailable');
    return bridge
      .dispatch(
        options.threadId === undefined
          ? { kind: 'create' }
          : {
              kind: 'create',
              threadId: options.threadId,
              ...(options.threadDraftId === undefined ? {} : { draftId: options.threadDraftId }),
            },
      )
      .then((result) => {
        if (!result.ok)
          throw new AttachmentStagingRefusal(STAGING_FAILURE_OF_REFUSAL[result.reason]);
        if (result.kind !== 'create') throw new AttachmentStagingRefusal('stage-failed');
        return result.draftId;
      });
  };

  const stagingFailureReason = (kind: StagingFailure, fileName: string): string => {
    switch (kind) {
      case 'protected':
        return t`${fileName} looks like a credentials file, so it wasn't attached.`;
      case 'source-unresponsive':
        return t`${fileName} couldn't be reached, so it wasn't attached. Try adding it again.`;
      case 'stage-failed':
        return t`Couldn't save a copy of ${fileName} to attach it.`;
      case 'read-failed':
        return t`Couldn't read ${fileName}.`;
    }
  };

  const describeStagingFailure = (
    error: unknown,
    fileName: string,
  ): { readonly kind: StagingFailure; readonly reason: string } => {
    const kind = stagingFailureOf(error);
    return { kind, reason: stagingFailureReason(kind, fileName) };
  };

  const stageInDraft = async (file: File, draft: Promise<string>): Promise<string> => {
    const bridge = window.okDesktop?.chatAttachments;
    if (bridge === undefined) throw new Error('staging-unavailable');
    const draftId = await draft;
    const source = options.absPathOf?.(file);
    const result = source
      ? await bridge.dispatch({ kind: 'stage-path', draftId, path: source })
      : await bridge.dispatch({
          kind: 'stage',
          draftId,
          name: file.name || 'attachment',
          bytes: await readStagedBytes(file),
        });
    if (!result.ok) throw new AttachmentStagingRefusal(STAGING_FAILURE_OF_REFUSAL[result.reason]);
    if (result.kind !== 'stage') throw new AttachmentStagingRefusal('stage-failed');
    return result.path;
  };

  const stagePath = async (
    file: File,
  ): Promise<{ readonly path: string; readonly staged: boolean }> => {
    if (transferredRef.current && options.threadId === undefined) {
      draftRef.current = null;
      draftIdRef.current = undefined;
      transferredRef.current = false;
    }
    if (draftRef.current === null) {
      const generation = generationRef.current;
      const newChatFolder = options.threadId === undefined ? options.newChatFolder : undefined;
      const made =
        newChatFolder === undefined
          ? createDraft()
          : newChatFolder.composerFolder().catch((error: unknown) => {
              throw new AttachmentStagingRefusal(
                error instanceof FolderUnavailableError && error.reason !== 'unavailable'
                  ? STAGING_FAILURE_OF_REFUSAL[error.reason]
                  : 'stage-failed',
              );
            });
      draftRef.current = made.then((id) => {
        if (generation === generationRef.current) draftIdRef.current = id;
        return id;
      });
    }
    const draft = draftRef.current;
    stagingWrites.current.set(draft, (stagingWrites.current.get(draft) ?? 0) + 1);
    const staging = await stageInDraft(file, draft)
      .then((path) => ({ path, staged: true }))
      .catch((error: unknown) => {
        const original = options.absPathOf?.(file);
        const failure = stagingFailureOf(error);
        if (failure === 'protected' && original) return { path: original, staged: false };
        if (!DRAFT_UNTOUCHED_BY_FAILURE[failure]) unverifiedDrafts.current.add(draft);
        throw error;
      })
      .finally(() => {
        stagingWrites.current.set(draft, (stagingWrites.current.get(draft) ?? 1) - 1);
      });
    if (staging.staged) {
      const paths = stagedPaths.current.get(draft) ?? new Set<string>();
      paths.add(staging.path);
      stagedPaths.current.set(draft, paths);
    }
    return staging;
  };

  const commit = (next: readonly AttachmentPart[], generation: number): void => {
    if (generation !== generationRef.current) return;
    attachmentsRef.current = next;
    setPendingAttachments(next);
  };

  const ingestFiles = async (files: readonly File[], signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return;
    const generation = generationRef.current;
    if (window.okDesktop !== undefined && files.length > 0)
      commit([...attachmentsRef.current], generation);
    const placeholders = files.map((file) => ({
      id: crypto.randomUUID(),
      name: file.name || 'attachment',
      mimeType: file.type || '',
    }));
    setPendingUploads((previous) => [...previous, ...placeholders]);
    signal?.addEventListener(
      'abort',
      () => {
        const dropped = new Set<string>(placeholders.map((placeholder) => placeholder.id));
        setPendingUploads((previous) => previous.filter((p) => !dropped.has(p.id)));
      },
      { once: true },
    );
    activePreparations.current += files.length;
    let workspaceContentDir = options.workspaceContentDir;
    const desktop = window.okDesktop;
    const cloudBrain = getCloudBrain();
    if (cloudBrain !== null && desktop?.cloud !== undefined) {
      try {
        const folder = await desktop.cloud.getFolderState({ projectUrl: cloudBrain.projectUrl });
        workspaceContentDir = folder?.folder;
      } catch {
        console.warn('[acp-attachment] folder lookup unavailable');
      }
    }
    const stopped = () => generation !== generationRef.current || signal?.aborted === true;
    const refuse = (id: string, file: File, reason: string): void => {
      if (window.okDesktop === undefined || stopped()) return;
      refusedFiles.current.set(id, file);
      setRefusedAttachments((previous) => [
        ...previous,
        { id, name: file.name || 'attachment', reason },
      ]);
    };
    const report = (message: string): void => {
      if (!stopped()) options.onError(message);
    };
    const refusals: AttachmentRefusal[] = [];
    let tooLargeTotalCount = 0;
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const placeholderId = placeholders[i]?.id;
      if (file === undefined || placeholderId === undefined) continue;
      if (stopped()) {
        activePreparations.current -= files.length - i;
        return;
      }
      try {
        let staged = false;
        const outcome = await fileToAttachment(file, {
          absPathOf: options.absPathOf,
          workspaceContentDir,
          pathSeparator: options.pathSeparator ?? (desktop?.platform === 'win32' ? '\\' : '/'),
          imageBudgetBytes:
            MAX_TOTAL_ATTACHMENT_BYTES - totalEmbeddedAttachmentBytes(attachmentsRef.current),
          ...(window.okDesktop === undefined
            ? {}
            : {
                stagePath: async (file: File) => {
                  const staging = await stagePath(file);
                  staged = staging.staged;
                  return staging.path;
                },
              }),
        }).finally(() => {
          activePreparations.current -= 1;
        });
        setPendingUploads((previous) => previous.filter((p) => p.id !== placeholderId));
        if (signal?.aborted) continue;
        if (!outcome.ok) {
          logAttachmentRejection(options.surface ?? 'composer', file, outcome.error);
          const reason = isAttachmentRefusal(outcome.error)
            ? describeAttachmentRefusals([outcome.error]).join(' ')
            : describeImageError(outcome.error);
          refuse(placeholderId, file, reason);
          if (isAttachmentRefusal(outcome.error)) refusals.push(outcome.error);
          else report(reason);
          continue;
        }
        const current = attachmentsRef.current;
        let part = outcome.part;
        if (
          totalEmbeddedAttachmentBytes(current) + embeddedAttachmentBytes(outcome.part) >
          MAX_TOTAL_ATTACHMENT_BYTES
        ) {
          if (desktop !== undefined && 'path' in part && part.path !== undefined) {
            part = {
              kind: 'path',
              path: part.path,
              name: part.name,
              attachmentKind: part.kind === 'image' ? 'image' : 'file',
              sizeBytes: file.size,
            };
          } else {
            tooLargeTotalCount += 1;
            logAttachmentRejection(options.surface ?? 'composer', rejectedPart(part), {
              kind: 'total-too-large',
              limitBytes: MAX_TOTAL_ATTACHMENT_BYTES,
            });
            continue;
          }
        }
        const duplicate = current.some(
          (existing) =>
            'path' in existing &&
            'path' in part &&
            existing.path !== undefined &&
            existing.path === part.path,
        );
        if (!duplicate) {
          if (staged) stagedFiles.current.set(part, file);
          sourceFiles.current.set(part, file);
          commit([...current, part], generation);
        }
      } catch (error) {
        setPendingUploads((previous) => previous.filter((p) => p.id !== placeholderId));
        if (generation === generationRef.current && draftIdRef.current === undefined)
          draftRef.current = null;
        const fileName = file.name || 'attachment';
        const { kind, reason } = describeStagingFailure(error, fileName);
        logStagingFailure(kind);
        refuse(placeholderId, file, reason);
        report(reason);
      }
    }
    for (const message of describeAttachmentRefusals(refusals)) report(message);
    if (tooLargeTotalCount > 0) {
      const budgetKb = attachmentBudgetKb();
      report(
        t`${plural(tooLargeTotalCount, {
          one: `Skipped # file — attachments can't total more than ${budgetKb} KB per message.`,
          other: `Skipped # files — attachments can't total more than ${budgetKb} KB per message.`,
        })}`,
      );
    }
  };

  const prepareSubmission: ComposerAttachments['prepareSubmission'] = async () => {
    const generation = generationRef.current;
    let parts = attachmentsRef.current;
    let attachmentDraftId: string | undefined;
    const probe = window.okDesktop?.project?.checkTargetExists;
    const missing = new Set<AttachmentPart>();
    if (probe !== undefined) {
      const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
      const results = await Promise.all(
        parts.map(async (part) => {
          if (!('path' in part) || part.path === undefined) return null;
          const path = part.path;
          const split = path.lastIndexOf(separator);
          if (
            split < 0 ||
            !(path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\'))
          )
            return null;
          try {
            return await probe({
              projectPath:
                split === 2 && path[1] === ':'
                  ? path.slice(0, split + 1)
                  : path.slice(0, split) || separator,
              path: path.slice(split + 1),
              kind:
                part.kind === 'folder' || (part.kind === 'path' && part.attachmentKind === 'folder')
                  ? 'folder'
                  : 'doc',
            });
          } catch {
            console.warn('[acp-attachment] existence check unavailable');
            return null;
          }
        }),
      );
      if (generation !== generationRef.current) return null;
      for (const [index, part] of parts.entries()) {
        if (results[index] !== 'missing') continue;
        missing.add(part);
        setRefusedAttachments((previous) => [
          ...previous,
          {
            id: crypto.randomUUID(),
            name: part.name,
            reason: t`This file is no longer available. Attach it again.`,
          },
        ]);
        console.warn('[acp-attachment] send refused', { kind: 'file-missing' });
      }
    }
    if (generation !== generationRef.current) return null;
    const ready =
      parts === attachmentsRef.current && missing.size === 0
        ? parts
        : parts.filter((part) => !missing.has(part) && attachmentsRef.current.includes(part));
    if (missing.size > 0)
      commit(
        attachmentsRef.current === parts
          ? ready
          : attachmentsRef.current.filter((part) => !missing.has(part)),
        generation,
      );
    parts = ready;
    while (options.threadId === undefined) {
      const source = draftRef.current;
      const paths = source === null ? undefined : stagedPaths.current.get(source);
      const staged = parts.filter((part) => stagedFiles.current.has(part));
      const matches =
        source !== null &&
        !unverifiedDrafts.current.has(source) &&
        (stagingWrites.current.get(source) ?? 0) === 0 &&
        paths !== undefined &&
        paths.size === staged.length &&
        staged.every((part) => 'path' in part && part.path !== undefined && paths.has(part.path));
      const mustCopy = transferredRef.current || activePreparations.current > 0 || !matches;
      const draft = staged.length === 0 ? null : mustCopy ? createDraft() : source;
      if (!transferredRef.current) releaseNewChatDraft(draftIdRef.current, draft === source);
      transferredRef.current = true;
      let targetId: string | undefined;
      try {
        targetId = draft === null ? undefined : await draft;
      } catch (error) {
        if (!(error instanceof AttachmentStagingRefusal)) throw error;
        if (generation !== generationRef.current) return null;
        const reason = t`Attachments could not be prepared. Your draft was kept. Try again.`;
        options.onError(reason, 'preparation');
        return null;
      }
      if (generation !== generationRef.current) return null;
      attachmentDraftId = targetId;
      preparedDraftId.current = { id: targetId };
      const replacements = new Map<AttachmentPart, AttachmentPart>();
      for (const part of parts) {
        if (!('path' in part) || part.path === undefined) continue;
        const file = stagedFiles.current.get(part);
        const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
        if (
          file === undefined ||
          draft === null ||
          (!mustCopy && part.path.includes(`${separator}${targetId}${separator}`))
        )
          continue;
        let path: string;
        try {
          path = await stageInDraft(file, draft);
        } catch (error) {
          if (!(error instanceof AttachmentStagingRefusal)) throw error;
          if (generation !== generationRef.current) return null;
          const fileName = part.name;
          commit(
            attachmentsRef.current.filter((current) => current !== part),
            generation,
          );
          const { kind, reason } = describeStagingFailure(error, fileName);
          setRefusedAttachments((previous) => [
            ...previous,
            { id: crypto.randomUUID(), name: fileName, reason },
          ]);
          logStagingFailure(kind);
          return null;
        }
        if (generation !== generationRef.current) return null;
        const next = { ...part, path };
        stagedFiles.current.set(next, file);
        sourceFiles.current.set(next, file);
        replacements.set(part, next);
      }
      const live = parts.filter((part) => attachmentsRef.current.includes(part));
      if (live.length !== parts.length) {
        if (mustCopy && targetId !== undefined)
          await window.okDesktop?.chatAttachments?.dispatch({ kind: 'discard', draftId: targetId });
        if (generation !== generationRef.current) return null;
        parts = live;
        continue;
      }
      if (replacements.size > 0) {
        const current = attachmentsRef.current;
        const updated = current.map((part) => replacements.get(part) ?? part);
        commit(updated, generation);
        parts = current === parts ? updated : parts.map((part) => replacements.get(part) ?? part);
      }
      break;
    }
    return { attachments: parts, attachmentDraftId };
  };

  const clearSent = (submitted?: readonly AttachmentPart[]): void => {
    if (submitted !== undefined && submitted !== attachmentsRef.current) {
      commit(
        attachmentsRef.current.filter((part) => !submitted.includes(part)),
        generationRef.current,
      );
      return;
    }
    generationRef.current += 1;
    discardDraft(options.threadId);
    commit([], generationRef.current);
    setPendingUploads([]);
  };

  return {
    refusedAttachments,
    removeRefused: (id) => {
      refusedFiles.current.delete(id);
      setRefusedAttachments((previous) => previous.filter((part) => part.id !== id));
    },
    fileOfRefused: (id) => refusedFiles.current.get(id),
    prepareToSend: async () => (await prepareSubmission())?.attachments ?? null,
    prepareSubmission,
    clearSent,
    pendingAttachments,
    pendingUploads,
    ingestFiles,
    getAttachments: () => attachmentsRef.current,
    filesOf: (parts) =>
      parts.flatMap((part) => {
        const file = sourceFiles.current.get(part);
        return file === undefined ? [] : [file];
      }),
    appendParts: (parts) => commit([...attachmentsRef.current, ...parts], generationRef.current),
    takeDraftId: () => {
      if (!transferredRef.current) releaseNewChatDraft(draftIdRef.current, true);
      transferredRef.current = true;
      return preparedDraftId.current === null ? draftIdRef.current : preparedDraftId.current.id;
    },
    removeAt: (index: number) => {
      commit(
        attachmentsRef.current.filter((_, i) => i !== index),
        generationRef.current,
      );
    },
    clear: () => {
      generationRef.current += 1;
      discardDraft(options.threadId);
      commit([], generationRef.current);
      setPendingUploads([]);
      refusedFiles.current.clear();
      setRefusedAttachments([]);
    },
  };
}
