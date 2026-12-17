import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent } from 'react';
import { windowReportTaken } from '@/lib/acp/agent-host';
import { noteAppliedReport } from '@/lib/applied-window-report';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { publishHiddenFilesMenuState } from '@/lib/view-menu-state-store';
import { usePresentedBrainAccessAt, usePresentedFileStateAt } from '../file-access';
import { shellQueries, signedInSessionQueryOptions, skippedAccountQuery } from '../shell-data';
import { shellWorkspaces } from '../shell-lists';
import { shellBrainPath } from '../shell-paths';
import { useAddressCloudBrain } from '../use-address-cloud-brain';
import { usePresentedRoute } from '../use-shell-location';
import { useSettledWindowTarget } from './settled-window-target';
import { shellWindowOf } from './start-desktop-window';
import { windowBridge } from './window-bridge';
import { type Lookup, presentsBrainContent, windowReportOf } from './window-report';

const PAGE = crypto.randomUUID();

function lookup<T>(loading: boolean, value: T): Lookup<T> {
  return loading ? { kind: 'loading' } : { kind: 'known', value };
}

export function WindowReporter() {
  const { place, workspaceAlias, brainAlias } = usePresentedRoute();
  const settled = useSettledWindowTarget();
  const session = useQuery(signedInSessionQueryOptions());
  const accountId = session.data?.status === 'signed-in' ? session.data.account.accountId : null;
  const queries = accountId === null ? null : shellQueries(accountId);
  const workspaces = useQuery({
    ...(queries?.workspaces() ?? skippedAccountQuery),
    enabled: accountId !== null && workspaceAlias !== null,
  });
  const workspace =
    workspaces.data === undefined
      ? undefined
      : (shellWorkspaces(workspaces.data).find((listed) => listed.alias === workspaceAlias) ??
        null);
  const cloud = useAddressCloudBrain(place, workspaceAlias, brainAlias);
  const localBrainId = place.kind === 'local-brain' ? place.brainId : null;
  const localBrains = useQuery({
    ...thisComputerBrainsReadOptions(),
    enabled: localBrainId !== null,
  });
  const presentedAccess = usePresentedBrainAccessAt(
    place.kind === 'project' ? place.brainPath : null,
  );
  const fileState = usePresentedFileStateAt(place.kind === 'project' ? place.brainPath : null);
  const report = windowReportOf({
    place,
    account:
      cloud.kind === 'brain'
        ? cloud.brain.account
        : accountId === null
          ? null
          : session.data?.status === 'signed-in'
            ? session.data.account
            : null,
    workspaceId:
      cloud.kind === 'brain'
        ? { kind: 'known', value: cloud.brain.workspaceId }
        : lookup(
            workspace === undefined && workspaces.isPending && workspaces.fetchStatus !== 'idle',
            workspace?.workspaceId ?? null,
          ),
    workspaceName: workspace?.name ?? null,
    brain:
      cloud.kind === 'brain'
        ? {
            kind: 'known',
            value: { brainId: cloud.brain.brainId, name: cloud.listed?.name ?? cloud.name },
          }
        : lookup(cloud.kind === 'unanswered', null),
    currentPath:
      cloud.kind === 'brain' && cloud.workspace !== undefined && cloud.listed !== undefined
        ? shellBrainPath(cloud.workspace.alias, cloud.listed.alias)
        : undefined,
    localBrainName:
      localBrainId === null
        ? null
        : (localBrains.data?.find((brain) => brain.id === localBrainId)?.name ?? null),
    presentsBrain: presentsBrainContent(presentedAccess, fileState === 'shown'),
    waitsForFile: presentedAccess?.kind === 'file' && fileState === 'opening',
  });
  const sent =
    report === null ? null : { ...report, page: PAGE, ...(settled === 0 ? {} : { settled }) };
  const reportKey = sent === null ? null : JSON.stringify(sent);
  const sendReport = useEffectEvent(() => {
    if (sent === null) return;
    if (sent.view.kind !== 'brain') publishHiddenFilesMenuState(false, false, false);
    shellWindowOf(windowBridge())
      .report(sent)
      .then(
        () => {
          noteAppliedReport(sent.view);
          windowReportTaken();
        },
        (error: unknown) => {
          console.warn('[desktop-window] main did not take the window report', error);
        },
      );
  });
  useEffect(() => {
    if (reportKey !== null) sendReport();
  }, [reportKey]);
  return null;
}
