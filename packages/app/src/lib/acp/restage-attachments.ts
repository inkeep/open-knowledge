import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRefusal,
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';

export interface AttachmentBridge {
  dispatch(request: ChatAttachmentRequest): Promise<ChatAttachmentResult>;
}

export type RestageFailure = ChatAttachmentRefusal | 'changed' | 'unavailable';

export type RestagedAttachments =
  | { readonly kind: 'kept'; readonly attachments: readonly AttachmentPart[] | undefined }
  | {
      readonly kind: 'restaged';
      readonly attachments: readonly AttachmentPart[];
      readonly attachmentDraftId: string;
    }
  | { readonly kind: 'failed'; readonly name: string | null; readonly reason: RestageFailure };

function digestOf(path: string, separator: '/' | '\\'): string | undefined {
  return path
    .split(separator)
    .at(-2)
    ?.match(/^[0-9a-f]{64}(?=-|$)/)?.[0];
}

export async function restageAttachments(
  attachments: readonly AttachmentPart[] | undefined,
  fromDraftId: string | undefined,
  bridge: AttachmentBridge | undefined,
  separator: '/' | '\\',
): Promise<RestagedAttachments> {
  const stagedPath = (part: AttachmentPart): string | null => {
    if (fromDraftId === undefined || !('path' in part)) return null;
    return part.path?.includes(`${separator}${fromDraftId}${separator}`) ? part.path : null;
  };
  if (
    attachments === undefined ||
    bridge === undefined ||
    !attachments.some((part) => stagedPath(part) !== null)
  )
    return { kind: 'kept', attachments };
  const draft = await bridge.dispatch({ kind: 'create' }).catch(() => null);
  if (draft?.ok !== true || draft.kind !== 'create')
    return {
      kind: 'failed',
      name: null,
      reason: draft?.ok === false ? draft.reason : 'unavailable',
    };
  const restaged: AttachmentPart[] = [];
  for (const part of attachments) {
    const path = stagedPath(part);
    if (path === null) {
      restaged.push(part);
      continue;
    }
    const staged = await bridge
      .dispatch({ kind: 'stage-path', draftId: draft.draftId, path })
      .catch(() => null);
    const attached = digestOf(path, separator);
    if (
      staged === null ||
      !staged.ok ||
      staged.kind !== 'stage' ||
      (attached !== undefined && digestOf(staged.path, separator) !== attached)
    ) {
      await bridge.dispatch({ kind: 'discard', draftId: draft.draftId }).catch(() => null);
      const reason: RestageFailure =
        staged === null
          ? 'unavailable'
          : !staged.ok
            ? staged.reason
            : staged.kind !== 'stage'
              ? 'unavailable'
              : 'changed';
      return { kind: 'failed', name: part.name, reason };
    }
    restaged.push({ ...part, path: staged.path });
  }
  return { kind: 'restaged', attachments: restaged, attachmentDraftId: draft.draftId };
}
