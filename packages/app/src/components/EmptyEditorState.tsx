import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { Trans } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { ComposerBlob } from '@/components/empty-state/ComposerBlob';
import { CreatePromptComposer } from '@/components/empty-state/CreatePromptComposer';
import { CreateFileLink, CreateView, NewFileLink } from '@/components/empty-state/CreateView';
import { EmbeddedView } from '@/components/empty-state/EmbeddedView';
import { NewTabLayout } from '@/components/empty-state/NewTabLayout';
import { RecentFiles } from '@/components/empty-state/RecentFiles';
import { useBrainEditAccess } from '@/components/empty-state/use-brain-edit-access';
import { useEmptyTabOffersOnlyNewFile } from '@/components/empty-state/use-empty-tab-offers-only-new-file';
import { filterVisibleEntries } from '@/components/file-tree-utils';
import { Button } from '@/components/ui/base-button';
import { useDocumentAccess } from '@/editor/document-access';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { useHomeArrivalShown } from '@/lib/home-ask';

export function EmptyEditorState({
  agentsOpen = false,
  onRageStreak,
}: {
  agentsOpen?: boolean;
  onRageStreak?: () => void;
}) {
  const [listing, setListing] = useState<{
    readonly count: number;
    readonly entries: readonly DocumentListEntry[];
  } | null>(null);
  const listingResolvedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let latestRequest = 0;

    async function refresh(fresh: boolean) {
      try {
        const { entries, request } = await fetchDocumentListShared({ fresh });
        if (cancelled || request < latestRequest) return;
        latestRequest = request;
        setListing({ count: countEntries(entries), entries });
        listingResolvedRef.current = true;
      } catch {
        if (!cancelled && !listingResolvedRef.current) {
          setListing({ count: 1, entries: [] });
          listingResolvedRef.current = true;
        }
      }
    }

    void refresh(false);
    const unsubscribe = subscribeToDocumentsChanged((channels) => {
      if (channels.includes('files')) void refresh(true);
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const offersOnlyNewFile = useEmptyTabOffersOnlyNewFile();
  const { canEdit } = useDocumentAccess();
  const showsHomeAsk = useHomeArrivalShown();
  const isEmbedded = useIsEmbedded();
  const brainAccess = useBrainEditAccess();
  const isOnboarding = listing?.count === 0;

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
        {listing === null ? null : brainAccess === 'view-only' ? (
          <NewTabLayout heading="brain-name">
            <RecentFiles entries={listing.entries} />
          </NewTabLayout>
        ) : isEmbedded && agentsOpen && !showsHomeAsk ? (
          <NewTabLayout>
            <CreateFileLink />
          </NewTabLayout>
        ) : isEmbedded ? (
          <EmbeddedView scenario={isOnboarding ? 'new-project' : 'existing-repo'} />
        ) : isOnboarding ? (
          <OnboardingView onRageStreak={onRageStreak} />
        ) : (
          <CreateView
            onRageStreak={onRageStreak}
            recentFiles={<RecentFiles entries={listing.entries} />}
          />
        )}
      </div>
    </div>
  );
}

export function countEntries(
  entries: ReadonlyArray<{ kind?: unknown; docName?: string; path?: string }>,
): number {
  return filterVisibleEntries(entries).filter(
    (entry) => entry.kind === 'document' || entry.kind === 'folder',
  ).length;
}

function OnboardingView({ onRageStreak }: { onRageStreak?: () => void }) {
  return (
    <NewTabLayout>
      <CreatePromptComposer
        scenario="new-project"
        peek={<ComposerBlob onRageStreak={onRageStreak} />}
        actions={<NewFileLink />}
      />
    </NewTabLayout>
  );
}
