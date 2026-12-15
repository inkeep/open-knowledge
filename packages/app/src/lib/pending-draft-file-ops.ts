import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { msg, t } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { PendingDraftCopyKeptError, withPendingDrafts } from '@/editor/pending-draft-moves';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { getBrainScopeGeneration } from './brain-scope';
import { brainSetupUnavailableCopy } from './cloud-connection-copy';
import { pendingPageRefusal, pendingPageTakenRefusal } from './create-page-request';
import {
  admitPendingBrainDeletion,
  admitPendingBrainRename,
  pendingDraftScope,
  pendingPageName,
} from './pending-brain-pages';
import { notePageChangedDuringSetup } from './pending-brain-record';

export type PendingDraftRename =
  | {
      readonly kind: 'renamed';
      readonly renamed: readonly RenamedDocMapping[];
      readonly warning?: ReactElement;
    }
  | { readonly kind: 'refused'; readonly message: ProseMessage }
  | { readonly kind: 'setup-finished' };

export type PendingDraftDeletion =
  | {
      readonly kind: 'deleted';
      readonly deletedDocNames: readonly string[];
      readonly warning?: ReactElement;
    }
  | { readonly kind: 'refused'; readonly message: ProseMessage }
  | { readonly kind: 'setup-finished' };

interface PathRename {
  readonly kind: 'file' | 'folder' | 'asset';
  readonly fromPath: string;
  readonly toPath: string;
}

function draftDocName(path: string): string {
  return path.replace(/\.md$/i, '');
}

function draftFileName(docName: string): string {
  return `${docName}.md`;
}

function renameWaitsForSetupMessage(toPath: string): string {
  const words = brainSetupUnavailableCopy();
  return toPath.includes('/') ? t`Move to a folder. ${words}` : t`Change file type. ${words}`;
}

function refusalMessage({
  title,
  noticeTitle,
}: ReturnType<typeof pendingPageRefusal>): ProseMessage {
  return noticeTitle === undefined ? title : { text: title, rich: noticeTitle };
}

export async function renamePendingDraftPath(
  brainId: string,
  { kind, fromPath, toPath }: PathRename,
  move: (mapping: RenamedDocMapping) => Promise<void>,
): Promise<PendingDraftRename> {
  if (kind === 'folder') return { kind: 'refused', message: brainSetupUnavailableCopy() };
  const name = pendingPageName(toPath);
  if (name.kind === 'refused')
    return {
      kind: 'refused',
      message:
        name.reason === 'after-setup'
          ? renameWaitsForSetupMessage(toPath)
          : refusalMessage(pendingPageRefusal(toPath, name.reason)),
    };
  const fromDocName = draftDocName(fromPath);
  const scope = pendingDraftScope(brainId);
  if (scope === null) return { kind: 'refused', message: t`Failed to rename path` };
  const generation = getBrainScopeGeneration();
  return withPendingDrafts(scope, async (): Promise<PendingDraftRename> => {
    const admission = await admitPendingBrainRename(brainId, fromDocName, name.docName, generation);
    switch (admission.kind) {
      case 'setup-finished':
        return { kind: 'setup-finished' };
      case 'taken':
        return {
          kind: 'refused',
          message: refusalMessage(pendingPageTakenRefusal(toPath, name.docName, admission.by)),
        };
      case 'not-a-draft':
      case 'project-changed':
      case 'unlisted':
        return { kind: 'refused', message: t`Failed to rename path` };
      case 'admitted':
        break;
    }
    const mapping = { fromDocName, toDocName: name.docName };
    const fileName = draftFileName(fromDocName);
    try {
      await move(mapping);
    } catch (error) {
      if (error instanceof PendingDraftCopyKeptError) {
        notePageChangedDuringSetup(scope.accountId, brainId, fromDocName, name.docName);
        return {
          kind: 'renamed',
          renamed: [mapping],
          warning: renderLocalizedMessage(
            msg({
              message:
                'Renamed. The old copy of {fileName} couldn\u2019t be removed from this device yet, so that name stays taken for now.',
            }),
            { fileName: renderEntityName(fileName) },
          ),
        };
      }
      console.warn('[pending-draft-file-ops] moving a draft to its new name failed', {
        brainId,
        ...mapping,
        error,
      });
      return {
        kind: 'refused',
        message: namedMessage(
          msg({
            message:
              'Couldn’t rename {fileName}. It’s still saved on this device under its old name.',
          }),
          { fileName },
        ),
      };
    }
    notePageChangedDuringSetup(scope.accountId, brainId, fromDocName, name.docName);
    return { kind: 'renamed', renamed: [mapping] };
  });
}

export async function deletePendingDraftPath(
  brainId: string,
  target: { readonly kind: 'file' | 'folder' | 'asset'; readonly path: string },
  discard: (docName: string) => Promise<void>,
): Promise<PendingDraftDeletion> {
  if (target.kind !== 'file') return { kind: 'refused', message: brainSetupUnavailableCopy() };
  const docName = draftDocName(target.path);
  const scope = pendingDraftScope(brainId);
  if (scope === null) return { kind: 'refused', message: t`Failed to delete path` };
  const generation = getBrainScopeGeneration();
  return withPendingDrafts(scope, async (): Promise<PendingDraftDeletion> => {
    const admission = await admitPendingBrainDeletion(brainId, docName, generation);
    switch (admission.kind) {
      case 'setup-finished':
        return { kind: 'setup-finished' };
      case 'not-a-draft':
      case 'project-changed':
      case 'unlisted':
        return { kind: 'refused', message: t`Failed to delete path` };
      case 'admitted':
        break;
    }
    const fileName = draftFileName(docName);
    try {
      await discard(docName);
    } catch (error) {
      if (error instanceof PendingDraftCopyKeptError) {
        notePageChangedDuringSetup(scope.accountId, brainId, docName, null);
        return {
          kind: 'deleted',
          deletedDocNames: [docName],
          warning: renderLocalizedMessage(
            msg({
              message:
                'Deleted. {fileName} won\u2019t reach the brain, but its copy couldn\u2019t be removed from this device yet.',
            }),
            { fileName: renderEntityName(fileName) },
          ),
        };
      }
      console.warn('[pending-draft-file-ops] discarding a draft failed', {
        brainId,
        docName,
        error,
      });
      return {
        kind: 'refused',
        message: namedMessage(
          msg({ message: 'Couldn’t delete {fileName}. It’s still saved on this device.' }),
          { fileName },
        ),
      };
    }
    notePageChangedDuringSetup(scope.accountId, brainId, docName, null);
    return { kind: 'deleted', deletedDocNames: [docName] };
  });
}
