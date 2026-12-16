import { reservedAppFolderOf } from '@inkeep/openknowledge-core/constants/cc1';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type {
  UploadNameRefusalReason,
  UploadPathRefusalReason,
  UploadRefusal,
  UploadRefusalNextStep,
} from '@inkeep/openknowledge-core/uploads';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { formatLocalizedDecimalByteSize, formatLocalizedFileSize } from '@/lib/byte-size';
import { pathInputError } from '@/lib/path-input-message';
import { renderLocalizedMessage, renderOnLocaleChange } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import {
  type StorageRefusedLimit,
  showWorkspaceStorageRefusal,
  workspaceStorageRefusalMessage,
} from '@/lib/workspace-storage-refusal';

export interface UploadFailureCopy {
  readonly title: string;
  readonly noticeTitle?: ReactElement;
  readonly description?: string;
  readonly namesFile?: true;
  readonly outOfStorage?: StorageRefusedLimit;
}

export interface UploadRefusalCopy extends UploadFailureCopy {
  readonly description: string;
}

export function messageCopy(message: string): UploadFailureCopy {
  return { title: message };
}

export function fileMessageCopy(message: string): UploadFailureCopy {
  return { title: message, namesFile: true };
}

export function outOfStorageCopy(limit: StorageRefusedLimit): UploadFailureCopy {
  return { title: workspaceStorageRefusalMessage(limit), outOfStorage: limit };
}

export function uploadRefusalCopy(refusal: UploadRefusal, destination?: string): UploadRefusalCopy {
  if (refusal.cause === 'name' && refusal.nameReason === 'invalid-name') {
    const path = validateDestinationPath(refusal.fileName);
    if (!path.ok)
      return {
        ...fileMessageCopy(pathInputError(path)),
        description: nextStepCopy(refusal.nextStep),
      };
  }
  const message = reservedFolderTitle(refusal, destination) ?? refusalTitle(refusal);
  return {
    ...message,
    description: nextStepCopy(refusal.nextStep),
  };
}

function uploadTitle(
  message: MessageDescriptor,
  values: Record<string, string>,
  noticeValues: Record<string, ReactElement>,
) {
  return {
    title: i18n._({ ...message, values }),
    noticeTitle: renderLocalizedMessage(message, { ...values, ...noticeValues }),
  };
}

function reservedFolderTitle(refusal: UploadRefusal, destination?: string) {
  if (refusal.cause !== 'path' || refusal.pathReason !== 'reserved-path') return undefined;
  if (destination === undefined) return undefined;
  const folder = reservedAppFolderOf(destination);
  if (folder === undefined) return undefined;
  const path = escapeNameForDisplay(destination);
  return uploadTitle(
    msg({
      message: '{path} is inside {folder}, a folder reserved for the app, so it was not uploaded.',
    }),
    { path, folder },
    {
      path: renderFilePath(destination),
      folder: renderFilePath(folder),
    },
  );
}

export function uploadFailureText(copy: UploadFailureCopy): string {
  return copy.description === undefined ? copy.title : `${copy.title} ${copy.description}`;
}

export function uploadFailureOfFile(copy: UploadFailureCopy, storedName: string): string {
  if (copy.description !== undefined || copy.namesFile === true) return uploadFailureText(copy);
  const fileName = escapeNameForDisplay(storedName);
  const reason = copy.title;
  return t`${fileName}: ${reason}`;
}

export function toastUploadFailure(
  source: UploadFailureCopy | (() => UploadFailureCopy),
  fallbackDescription?: ReactElement,
): void {
  const copy = typeof source === 'function' ? source() : source;
  if (copy.outOfStorage !== undefined) {
    showWorkspaceStorageRefusal(copy.outOfStorage);
    return;
  }
  const titleOf = (current: UploadFailureCopy) => current.noticeTitle ?? current.title;
  const title =
    typeof source === 'function' ? renderOnLocaleChange(() => titleOf(source())) : titleOf(copy);
  const description =
    copy.description === undefined
      ? copy.namesFile === true
        ? undefined
        : fallbackDescription
      : typeof source === 'function'
        ? renderOnLocaleChange(() => source().description)
        : copy.description;
  toast.show({ title, tone: 'error', description });
}

function refusalTitle(refusal: UploadRefusal) {
  const fileName = escapeNameForDisplay(refusal.fileName);
  const namedFile = renderEntityName(refusal.fileName);
  const title = (message: MessageDescriptor, extra: Record<string, string> = {}) =>
    uploadTitle(message, { fileName, ...extra }, { fileName: namedFile });
  switch (refusal.cause) {
    case 'too-large': {
      if (refusal.limitBytes === undefined)
        return title(msg({ message: '{fileName} is too large to upload.' }));
      const limit = formatLocalizedFileSize(refusal.limitBytes);
      return title(msg({ message: '{fileName} is larger than the {limit} upload limit.' }), {
        limit,
      });
    }
    case 'quota': {
      if (refusal.limitBytes === undefined)
        return title(msg({ message: '{fileName} would take the brain past its storage limit.' }));
      const limit = formatLocalizedDecimalByteSize(refusal.limitBytes);
      return title(
        msg({ message: '{fileName} would take the brain past its {limit} storage limit.' }),
        { limit },
      );
    }
    case 'rate':
      return title(
        msg({ message: 'The cloud is busy with other uploads, so {fileName} was not uploaded.' }),
      );
    case 'name':
      return title(nameTitle(refusal.nameReason));
    case 'path':
      return title(pathTitle(refusal.pathReason));
    case 'case-clash': {
      const clashesWith = escapeNameForDisplay(refusal.clashesWith);
      return uploadTitle(
        msg({
          message:
            '{fileName} clashes with {clashesWith}, whose name differs only by letter case or accents.',
        }),
        { fileName, clashesWith },
        {
          fileName: namedFile,
          clashesWith: refusal.clashesWith.includes('/')
            ? renderFilePath(refusal.clashesWith)
            : renderEntityName(refusal.clashesWith),
        },
      );
    }
    default: {
      const exhaustive: never = refusal;
      return exhaustive;
    }
  }
}

function nameTitle(reason: UploadNameRefusalReason): MessageDescriptor {
  switch (reason) {
    case 'reserved-name':
      return msg({ message: '{fileName} is a name the operating system reserves.' });
    case 'trailing-space':
      return msg({ message: '“{fileName}” ends in a space, which a file name cannot.' });
    case 'invalid-name':
      return msg({ message: "{fileName} can't be used as a file name." });
    case 'collision-exhausted':
      return msg({ message: 'Too many files in this folder already share the name {fileName}.' });
    case 'other':
      return msg({ message: "The name {fileName} can't be used in this folder." });
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function pathTitle(reason: UploadPathRefusalReason): MessageDescriptor {
  switch (reason) {
    case 'secret-path':
      return msg({ message: '{fileName} looks like a credentials file, so it was not uploaded.' });
    case 'reserved-path':
      return msg({
        message: '{fileName} would go in a folder the brain reserves, so it was not uploaded.',
      });
    case 'ignored-path':
      return msg({ message: '{fileName} is a temporary or system file, so it was not uploaded.' });
    case 'folder-ignored':
      return msg({
        message: '{fileName} is in a place your synced folder ignores, so it was not uploaded.',
      });
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function nextStepCopy(step: UploadRefusalNextStep): string {
  switch (step) {
    case 'use-smaller-file':
      return t`Choose a smaller file, or make this one smaller and add it again.`;
    case 'free-storage':
      return t`Delete files the brain no longer needs, then add it again.`;
    case 'try-again-later':
      return t`Wait a moment, then add the file again.`;
    case 'rename-file':
      return t`Rename the file and add it again.`;
    case 'keep-on-computer':
      return t`Credentials stay on your computer. If this file holds none, rename it and add it again.`;
    case 'choose-other-folder':
      return t`Add it to a different folder.`;
    case 'add-original-file':
      return t`Add the original file instead.`;
    case 'change-ignore-rules':
      return t`Add it to a different folder, or change the folder's ignore rules.`;
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}
