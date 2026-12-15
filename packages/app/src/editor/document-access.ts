import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { createContext, use, useSyncExternalStore } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { isAppUpdateRequired, useAppUpdateRequired } from '@/lib/app-update-required';
import {
  accessWithoutHold,
  type BrainAccess,
  classifyDocumentEditAccess,
  type DocumentEditAccess,
  editsNow,
  fileViewAccess,
  getBrowserBrainEditAccess,
  subscribeBrowserBrain,
  type WriteHeldPhase,
} from '@/lib/brain-capabilities';
import {
  type BrainOpenState,
  getBrainOpenState,
  subscribeBrainOpenState,
} from '@/lib/brain-open-store';
import {
  accountSessionEndedForShownBrain,
  useAccountSessionEndedForShownBrain,
} from '@/lib/brain-session-ended';
import { isReadOnlyDocumentProvider } from './read-only-document';

export interface DocumentAccess extends BrainAccess {
  readonly writeHold: WriteHeldPhase | null;
}

function brainOpenPhase(): BrainOpenState['phase'] {
  return getBrainOpenState().phase;
}

function documentEditAccess(provider: HocuspocusProvider): DocumentEditAccess {
  return classifyDocumentEditAccess({
    brain: getBrowserBrainEditAccess(),
    file: isReadOnlyDocumentProvider(provider) ? fileViewAccess(undefined) : null,
    sessionEnded: accountSessionEndedForShownBrain(),
    updateRequired: isAppUpdateRequired(),
    phase: brainOpenPhase(),
  });
}

export function canEditDocument(provider: HocuspocusProvider): boolean {
  return editsNow(documentEditAccess(provider));
}

export function hasDocumentEditAccess(provider: HocuspocusProvider): boolean {
  return accessWithoutHold(documentEditAccess(provider)).canEdit;
}

function documentAccessOf(access: DocumentEditAccess, hasProvider: boolean): DocumentAccess {
  const { canEdit, canComment } = accessWithoutHold(access);
  if (access.kind !== 'write-held') return { canEdit, canComment, writeHold: null };
  return { canEdit: !hasProvider && canEdit, canComment, writeHold: access.phase };
}

export const DocumentEditsContext = createContext<boolean | null>(null);

export function useEditorTakesEdits(editor: Editor | undefined): boolean {
  const documentTakesEdits = use(DocumentEditsContext);
  return editor !== undefined && (documentTakesEdits ?? editor.isEditable);
}

export function useDocumentAccessRefusesEdits(): boolean {
  return use(DocumentEditsContext) === false;
}

export function useDocumentAccess(provider?: HocuspocusProvider): DocumentAccess {
  const brain = useSyncExternalStore(
    subscribeBrowserBrain,
    getBrowserBrainEditAccess,
    getBrowserBrainEditAccess,
  );
  const sessionEnded = useAccountSessionEndedForShownBrain();
  const updateRequired = useAppUpdateRequired();
  const phase = useSyncExternalStore(subscribeBrainOpenState, brainOpenPhase, brainOpenPhase);
  const fileAccess = useFileAccess();
  const file =
    fileAccess !== null
      ? fileViewAccess(fileAccess.capabilities)
      : provider !== undefined && isReadOnlyDocumentProvider(provider)
        ? fileViewAccess(undefined)
        : null;
  return documentAccessOf(
    classifyDocumentEditAccess({ brain, file, sessionEnded, updateRequired, phase }),
    provider !== undefined,
  );
}
