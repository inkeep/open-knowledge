export type ContentTrashKind = 'file' | 'folder' | 'asset';

export class ContentTrashPutError extends Error {
  constructor(cause: unknown) {
    super('The trash could not keep this item, so nothing was deleted', { cause });
    this.name = 'ContentTrashPutError';
  }
}

export function isContentTrashPutError(error: unknown): error is ContentTrashPutError {
  return error instanceof Error && error.name === 'ContentTrashPutError';
}

export interface StillMovingItem {
  readonly path: string;
  readonly movingTo: string;
}

export class ContentTrashStillMovingError extends Error {
  readonly items: readonly StillMovingItem[];

  constructor(items: readonly StillMovingItem[]) {
    super('The folder still holds items moving to another folder');
    this.name = 'ContentTrashStillMovingError';
    this.items = items;
  }
}

export function isContentTrashStillMovingError(
  error: unknown,
): error is ContentTrashStillMovingError {
  return error instanceof Error && error.name === 'ContentTrashStillMovingError';
}

export type ContentTrashUnsettledReason = 'git-operation' | 'file-conflict' | 'items-moving';

export class ContentTrashUnsettledError extends Error {
  readonly reason: ContentTrashUnsettledReason;

  constructor(reason: ContentTrashUnsettledReason) {
    super(`The brain is not settled (${reason})`);
    this.name = 'ContentTrashUnsettledError';
    this.reason = reason;
  }
}

export function isContentTrashUnsettledError(error: unknown): error is ContentTrashUnsettledError {
  return error instanceof Error && error.name === 'ContentTrashUnsettledError';
}

export class AttachmentPutBackError extends Error {
  constructor(cause: unknown) {
    super('The delete failed, and the attachment could not be put back; the journal keeps it', {
      cause,
    });
    this.name = 'AttachmentPutBackError';
  }
}

export function isAttachmentPutBackError(error: unknown): error is AttachmentPutBackError {
  return error instanceof Error && error.name === 'AttachmentPutBackError';
}
