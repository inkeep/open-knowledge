import { t } from '@lingui/core/macro';
import { useReducer, useRef } from 'react';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { toast } from '@/lib/toast';
import { showWorkspaceStorageRefusal } from '@/lib/workspace-storage-refusal';
import {
  isUploadActionBusy,
  transitionUploadAction,
  UPLOAD_ACTION_IDLE,
  type UploadActionState,
  type UploadOutcomeEvent,
} from './upload-action-state.ts';
import type { PickerUploadEntry } from './upload-breadcrumbs.ts';
import { UploadFailedError } from './upload-failure.ts';
import { uploadFile } from './upload-file.ts';
import { useUploadedValue } from './use-uploaded-value.ts';

export interface UploadOwner {
  readonly stillPicked: (url: string) => boolean;
  readonly set: (url: string) => void;
  readonly signal: AbortSignal;
}

export interface UploadAction {
  readonly state: UploadActionState;
  readonly busy: boolean;
  upload(file: File, owner?: UploadOwner): Promise<string | undefined>;
  refuse(message: string): void;
  dismiss(): void;
  abandon(): void;
}

interface UploadActionOptions {
  readonly entry: PickerUploadEntry;
  readonly value: string;
  readonly accept: readonly string[];
  readonly onUploaded: (url: string) => void;
  readonly onFailed?: (message: string) => void;
  readonly keepAnswer?: () => boolean;
}

function outcomeOfError(error: unknown, attempt: number): UploadOutcomeEvent {
  if (!(error instanceof UploadFailedError)) {
    console.error('[upload-action] upload failed', error);
    return { kind: 'failed', attempt, message: t`Upload failed — please try again` };
  }
  switch (error.kind) {
    case 'left-page':
      return { kind: 'left-page', attempt, message: error.message };
    case 'stopped':
      return { kind: 'stopped', attempt };
    default:
      return { kind: 'failed', attempt, message: error.message };
  }
}

export function useUploadAction({
  entry,
  value,
  accept,
  onUploaded,
  onFailed,
  keepAnswer,
}: UploadActionOptions): UploadAction {
  const singleFile = useSingleFileMode();
  const uploaded = useUploadedValue(value, onUploaded);
  const [state, dispatch] = useReducer(transitionUploadAction, UPLOAD_ACTION_IDLE);
  const latestAttempt = useRef(0);

  const upload = async (file: File, owner?: UploadOwner): Promise<string | undefined> => {
    latestAttempt.current += 1;
    const attempt = latestAttempt.current;
    dispatch({ kind: 'picked', attempt });
    try {
      const { url } = await uploadFile(file, accept, {
        entry,
        follow:
          owner === undefined
            ? uploaded.follow()
            : { signal: owner.signal, onMoved: (_fromUrl, toUrl) => owner.set(toUrl) },
        singleFile,
        onWaiting: (waiting) => dispatch({ kind: 'waiting', attempt, waiting }),
      });
      if (attempt !== latestAttempt.current) return undefined;
      const kept = owner === undefined ? keepAnswer?.() !== false : owner.stillPicked(url);
      if (!kept) {
        dispatch({ kind: 'stopped', attempt });
        return undefined;
      }
      if (owner === undefined) uploaded.set(url);
      else owner.set(url);
      dispatch({ kind: 'succeeded', attempt });
      return url;
    } catch (error) {
      const event = outcomeOfError(error, attempt);
      dispatch(event);
      if (event.kind === 'left-page') toast.show({ title: event.message, tone: 'warning' });
      if (event.kind === 'failed' && attempt === latestAttempt.current) {
        const outOfStorage = error instanceof UploadFailedError ? error.outOfStorage : undefined;
        if (outOfStorage === undefined) onFailed?.(event.message);
        else showWorkspaceStorageRefusal(outOfStorage);
      }
      return undefined;
    }
  };

  return {
    state,
    busy: isUploadActionBusy(state),
    upload,
    refuse: (message) => dispatch({ kind: 'refused', message }),
    dismiss: () => dispatch({ kind: 'dismissed' }),
    abandon: () => {
      latestAttempt.current += 1;
      dispatch({ kind: 'abandoned' });
    },
  };
}
