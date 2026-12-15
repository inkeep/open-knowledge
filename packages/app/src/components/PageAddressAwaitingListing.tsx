import { PendingBrainPresence } from '@/editor/PendingBrainPresence';
import { EditorSkeleton } from './EditorSkeleton';
import { ListingFailedState } from './ListingFailedState';
import { LiveAnnouncement, useAnnouncement } from './LiveAnnouncement';
import { usePageList } from './PageListContext';

export function PageAddressAwaitingListing({
  onLeaveFailure,
}: {
  onLeaveFailure: (heldFocus: boolean) => void;
}) {
  const { error, refetch } = usePageList();
  const [announcement, announce] = useAnnouncement();
  return (
    <>
      <LiveAnnouncement announcement={announcement} slot="page-address-listing-announcement" />
      {error === null ? (
        <>
          <PendingBrainPresence />
          <EditorSkeleton />
        </>
      ) : (
        <ListingFailedState
          message={error}
          onRetry={refetch}
          canClaimFocus
          onLeave={onLeaveFailure}
          announce={announce}
        />
      )}
    </>
  );
}
