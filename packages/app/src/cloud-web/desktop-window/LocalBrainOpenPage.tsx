import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Outlet, useMatch, useRouter, useRouterState } from '@tanstack/react-router';
import { useLayoutEffect, useState } from 'react';
import { BrainProviders } from '@/App';
import {
  MoveStartAcceptedContext,
  registerMoveFailureArrival,
} from '@/components/cloud/move-failure-arrival';
import { enterBrain } from '@/lib/brain-scope';
import { useRecordFirstOpen } from '@/lib/data/opened-brains';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { DeviceBrainSettingsHost } from '@/settings/root/DeviceBrainSettingsHost';
import { BrainConnecting } from '../BrainConnecting';
import { BrainSkeleton } from '../BrainSkeleton';
import { EditorActivityRoute } from '../EditorActivityRoute';
import { LazyLocalBrainSettingsDialog } from '../LazyBrainSettingsDialogs';
import { LocalBrainFirstImport } from '../LocalBrainFirstImport';
import { LocalBrainFolderMissing } from '../LocalBrainFolderMissing';
import { LocalBrainSettingsOpener } from '../LocalBrainSettingsOpener';
import { FollowLocalBrainServer } from './FollowLocalBrainServer';
import { LocalBrainDelete } from './LocalBrainDelete';
import { LocalBrainOpenFailed } from './LocalBrainOpenFailed';
import {
  DELETE_BRAIN_HASH,
  forgetDeleteLocalBrainRequest,
  goToThisComputerHome,
} from './local-brain-navigation';
import { LocalBrainDeletionHold, useLocalBrainOpen } from './use-local-brain-open';

export function LocalBrainOpenPage({ brainId }: { brainId: DeviceBrainId }) {
  const { t } = useLingui();
  const router = useRouter();
  const editorShown =
    useMatch({ from: '/this-device/$brainId/', shouldThrow: false }) !== undefined;
  const [acceptedAttemptId, setAcceptedAttemptId] = useState<string | null>(null);
  const listed = useQuery(thisComputerBrainsReadOptions()).data?.find(
    (brain) => brain.id === brainId,
  );
  const brainName = listed?.name ?? t`this brain`;
  const goHome = () => void goToThisComputerHome(router);
  const open = useLocalBrainOpen(brainId, (server) => {
    enterBrain({ brain: { host: 'device', brainId }, server });
  });
  const { state } = open;
  useRecordFirstOpen(state.kind === 'ready' ? { host: 'device', brainId } : undefined);
  const refusedBrainUrl =
    state.kind === 'failed' &&
    state.failure.kind === 'moved-to-cloud' &&
    state.failure.conversion.state === 'converting'
      ? state.failure.conversion.projectUrl
      : null;
  const deleteRequested = useRouterState({
    select: (shown) => `#${shown.location.hash}` === DELETE_BRAIN_HASH,
  });
  const deleteRequestSettled =
    deleteRequested &&
    (state.kind === 'ready' ||
      (state.kind === 'failed' &&
        (state.failure.kind !== 'folder-not-found' || listed !== undefined)));
  useLayoutEffect(() => {
    if (deleteRequestSettled) void forgetDeleteLocalBrainRequest(router);
  }, [deleteRequestSettled, router]);
  useLayoutEffect(() => {
    if (acceptedAttemptId === null || refusedBrainUrl === null) return;
    return registerMoveFailureArrival({
      attemptId: acceptedAttemptId,
      projectUrl: refusedBrainUrl,
    });
  }, [acceptedAttemptId, refusedBrainUrl]);

  switch (state.kind) {
    case 'opening':
      return state.retryingAfter?.kind === 'folder-not-found' ? (
        <LocalBrainFolderMissing
          brainName={brainName}
          folder={state.retryingAfter.folder}
          tryAgain={() => open.tryAgain()}
          goHome={goHome}
          retryPending
        />
      ) : (
        <BrainSkeleton />
      );
    case 'importing':
      return (
        <LocalBrainFirstImport
          brainName={brainName}
          progress={state.progress}
          cancel={() => {
            open.cancel();
            goHome();
          }}
        />
      );
    case 'ready':
      return (
        <DeviceBrainSettingsHost brain={{ host: 'device', brainId }}>
          <BrainProviders connecting={<BrainConnecting />}>
            <FollowLocalBrainServer
              brainId={brainId}
              server={state.server}
              reopening={open.reopening}
            />
            <LocalBrainSettingsOpener>
              <MoveStartAcceptedContext value={setAcceptedAttemptId}>
                <EditorActivityRoute editorShown={editorShown} />
                <Outlet />
                <LocalBrainDeletionHold value={open.holdReopen}>
                  <LazyLocalBrainSettingsDialog brainId={brainId} />
                </LocalBrainDeletionHold>
              </MoveStartAcceptedContext>
            </LocalBrainSettingsOpener>
          </BrainProviders>
        </DeviceBrainSettingsHost>
      );
    case 'failed':
      return state.failure.kind === 'folder-not-found' ? (
        <LocalBrainFolderMissing
          brainName={brainName}
          folder={state.failure.folder}
          deleteAction={
            listed && (
              <LocalBrainDelete
                brainId={brainId}
                name={listed.name}
                folder={null}
                requested={deleteRequested}
              />
            )
          }
          tryAgain={() => open.tryAgain()}
          goHome={goHome}
        />
      ) : (
        <LocalBrainOpenFailed failure={state.failure} tryAgain={open.tryAgain} goHome={goHome} />
      );
  }
}
