import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { Trans } from '@lingui/react/macro';
import { Plus } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useOptionalPageList } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { currentRoute } from '@/lib/app-route';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import {
  type AddCreatedPage,
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  nextFreeName,
  showCreatePageFailure,
  writeCreatedPageHash,
} from '@/lib/create-page';
import { useFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import { pageTitleOf } from '@/lib/listed-entry';
import { cn } from '@/lib/utils';
import { getEditorPath } from '../extensions/doc-context.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src';
import { useJsxComponentHost } from './jsx-host-context.tsx';

function newBoardSeed(hostPath: string | null, takenNames: Iterable<string>): CreatePageSeed {
  const slash = hostPath?.lastIndexOf('/') ?? -1;
  const initialDir = hostPath?.slice(0, slash + 1) ?? '';
  const stem = hostPath ? `${pageTitleOf(hostPath)}-board` : 'board';
  const path = nextFreeName(
    takenNames,
    (attempt) => `${initialDir}${stem}${attempt === 1 ? '' : `-${attempt}`}.excalidraw`,
  );
  return { initialDir, suggestedName: path.slice(initialDir.length) };
}

async function createBoardBeside(
  hostPath: string | null,
  taken: Iterable<string>,
  addPage: AddCreatedPage,
): Promise<{ path: DocumentPath } | undefined> {
  try {
    return await createPageFromSeedAndUpdate(newBoardSeed(hostPath, taken), { addPage });
  } catch (err) {
    showCreatePageFailure(err);
    return undefined;
  }
}

export function NewBoardButton({
  currentSrc,
  className,
}: {
  currentSrc: string;
  className?: string;
}): ReactNode {
  const host = useJsxComponentHost();
  const pageList = useOptionalPageList();
  const fileOps = useFileOpsCapabilities();
  const [busy, setBusy] = useState(false);
  const updateTextPropFrom = host?.updateTextPropFrom ?? null;
  if (host === null || updateTextPropFrom === null || pageList === null || !fileOps.createPage) {
    return null;
  }

  const createAndChoose = async () => {
    if (busy) return;
    setBusy(true);
    const scopeGeneration = getBrainScopeGeneration();
    const startRoute = currentRoute();
    const board = await createBoardBeside(
      getEditorPath(host.editor),
      [...pageList.pages, ...pageList.filePaths, ...pageList.assetPaths],
      pageList.addPage,
    );
    setBusy(false);
    if (
      board !== undefined &&
      updateTextPropFrom('src', currentSrc, mediaSrcOfAssetPath(board.path)) &&
      currentRoute() === startRoute
    ) {
      writeCreatedPageHash(board.path, scopeGeneration);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-disabled={busy || undefined}
      className={cn('gap-1.5 aria-disabled:opacity-50', className)}
      onClick={createAndChoose}
    >
      {busy ? (
        <>
          <Spinner className="size-3.5" aria-hidden="true" />
          <span>
            <Trans>Creating board</Trans>
          </span>
        </>
      ) : (
        <>
          <Plus className="size-3.5" aria-hidden="true" />
          <span>
            <Trans>New board</Trans>
          </span>
        </>
      )}
    </Button>
  );
}
