import { Trans } from '@lingui/react/macro';
import { use } from 'react';
import { CreateFileLink, CreateView } from '@/components/empty-state/CreateView';
import { EmbeddedView } from '@/components/empty-state/EmbeddedView';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import { RecentFiles } from '@/components/empty-state/RecentFiles';
import { useBrainEditAccess } from '@/components/empty-state/use-brain-edit-access';
import { useEmptyTabOffersOnlyNewFile } from '@/components/empty-state/use-empty-tab-offers-only-new-file';
import { filterVisibleEntries } from '@/components/file-tree-utils';
import { ListedEntriesContext } from '@/components/PageListContext';
import { Button } from '@/components/ui/base-button';
import { useDocumentAccess } from '@/editor/document-access';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { useHomeArrivalShown } from '@/lib/home-ask';

export function EmptyEditorState({
  agentsOpen = false,
  onRageStreak,
}: {
  agentsOpen?: boolean;
  onRageStreak?: () => void;
}) {
  const entries = use(ListedEntriesContext);
  const offersOnlyNewFile = useEmptyTabOffersOnlyNewFile();
  const { canEdit } = useDocumentAccess();
  const showsHomeAsk = useHomeArrivalShown();
  const isEmbedded = useIsEmbedded();
  const brainAccess = useBrainEditAccess();
  const isOnboarding = entries != null && countEntries(entries) === 0;

  if (offersOnlyNewFile && brainAccess !== 'view-only')
    return brainAccess === 'loading' ? null : (
      <div className="flex flex-1 items-center justify-center">
        <Button
          onClick={() => {
            if (canEdit) emitCreateTopLevelFile();
          }}
        >
          <Trans>New file</Trans>
        </Button>
      </div>
    );

  return (
    <div
      data-testid="empty-editor-state"
      className="@container/emptystate flex min-h-0 flex-1 flex-col items-center overflow-y-auto subtle-scrollbar"
    >
      <div className="flex w-full flex-1 flex-col items-center px-4 @md/emptystate:px-10 @2xl/emptystate:px-16">
        {entries === undefined ? null : brainAccess === 'view-only' ? (
          <NewTabLayout heading="brain-name">
            <RecentFiles entries={entries ?? []} />
          </NewTabLayout>
        ) : isEmbedded && agentsOpen && !showsHomeAsk ? (
          <NewTabLayout>
            <CreateFileLink />
          </NewTabLayout>
        ) : isEmbedded ? (
          <EmbeddedView scenario={isOnboarding ? 'new-project' : 'existing-repo'} />
        ) : isOnboarding ? (
          <CreateView scenario="new-project" onRageStreak={onRageStreak} />
        ) : (
          <CreateView
            onRageStreak={onRageStreak}
            recentFiles={<RecentFiles entries={entries ?? []} />}
          />
        )}
      </div>
    </div>
  );
}

export function countEntries(
  entries: ReadonlyArray<{ kind?: unknown; documentPath?: string; path?: string }>,
): number {
  return filterVisibleEntries(entries).filter(
    (entry) => entry.kind === 'document' || entry.kind === 'folder',
  ).length;
}
