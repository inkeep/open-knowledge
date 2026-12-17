import { PLAN_STORAGE_MEASURE_IDS } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useEarlierVersionContent } from '@/components/home/upgrade/use-earlier-version';
import { OnboardingCard } from '@/components/OnboardingCard';
import { SidebarMenu, SidebarMenuItem } from '@/components/ui/base-sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  isOpenBrainIn,
  type OpenBrainPlace,
  useOpenBrainFileCount,
} from '@/hooks/use-open-brain-file-count';
import { useOffersAgentSetup } from '@/lib/acp/agent-setup';
import { useShownBrain } from '@/lib/brain-scope';
import { localItem } from '@/lib/browser-storage/web-storage';
import { inviteOffered } from '@/lib/cloud-brain-catalog';
import { isOkDesktopHost } from '@/lib/ok-desktop-host';
import {
  createOnboardingCardStore,
  isOnboardingChecklistOpen,
  isOnboardingChecklistSettled,
  ONBOARDING_CARD_STORAGE_KEY,
  type OnboardingCardStore,
  showOnboardingChecklist,
  thisDeviceOnboardingStore,
  useOnboardingCardState,
} from '@/lib/onboarding-card-store';
import { checklistProgress, deviceChecklistStarts } from '@/lib/onboarding-checklist-rules';
import { workspaceStorageScope } from '@/lib/storage-scope';
import { homeActionsShown } from './home-actions';
import { shellQueries } from './shell-data';
import { useListedWorkspace } from './use-listed-workspace';
import { useThisComputerBrains } from './use-this-computer-brains';
import { useWorkspaceInviteProgress } from './use-workspace-invite-progress';

interface SeenSoFar {
  readonly brain: boolean;
  readonly file: boolean;
  readonly noFiles: boolean;
}

function useRecordSeen(store: OnboardingCardStore, { brain, file, noFiles }: SeenSoFar): void {
  useEffect(() => {
    if (brain) store.markStepComplete('brain');
    if (file) store.markStepComplete('file');
    else if (noFiles) store.activate();
  }, [store, brain, file, noFiles]);
}

function ProgressRing({ done, total }: { done: number; total: number }) {
  const { t } = useLingui();
  const label = t`Get set up · ${done} of ${total}`;
  const circumference = 2 * Math.PI * 7;
  return (
    <SidebarMenu className="hidden group-data-[collapsible=icon]:flex">
      <SidebarMenuItem>
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                role="img"
                aria-label={label}
                data-testid="onboarding-progress-ring"
                className="flex size-8 items-center justify-center"
              />
            }
          >
            <svg aria-hidden="true" viewBox="0 0 18 18" className="size-4.5 -rotate-90">
              <circle
                cx="9"
                cy="9"
                r="7"
                fill="none"
                strokeWidth="2"
                className="stroke-muted-foreground/25"
              />
              <circle
                cx="9"
                cy="9"
                r="7"
                fill="none"
                strokeWidth="2"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - done / total)}
                className="stroke-primary transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
              />
            </svg>
          </TooltipTrigger>
          <TooltipContent side="right">{label}</TooltipContent>
        </Tooltip>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export function ShellOnboardingChecklist({
  store,
  invited = null,
  agentsStore = thisDeviceOnboardingStore,
}: {
  store: OnboardingCardStore;
  invited?: boolean | null;
  agentsStore?: OnboardingCardStore;
}) {
  const state = useOnboardingCardState(store);
  const { usedAgents } = useOnboardingCardState(agentsStore).steps;
  const brainOpen = useShownBrain() !== null;
  const desktopBrain = isOkDesktopHost() && brainOpen;
  const offersAgentSetup = useOffersAgentSetup();
  const open = isOnboardingChecklistOpen(state);
  const steps = { brain: state.steps.brain, file: state.steps.file, invited, usedAgents };
  const { done, total } = checklistProgress(steps);
  const [celebrating, setCelebrating] = useState(false);
  if (open && done === total && !celebrating) setCelebrating(true);
  useEffect(() => {
    if (celebrating) store.markCompleted();
  }, [celebrating, store]);
  const shown = open || celebrating;
  useEffect(() => (shown ? showOnboardingChecklist() : undefined), [shown]);
  if (!shown) return null;
  return (
    <div className="overflow-x-clip group-data-[collapsible=icon]:contents in-data-[slot=shell-sidebar-slot]:[&>section]:min-w-[calc(var(--sidebar-width)-1rem-1px)] [&>section]:transition-opacity motion-reduce:[&>section]:transition-none starting:[&>section]:opacity-0 group-data-[collapsible=icon]:[&>section]:hidden">
      <OnboardingCard
        {...steps}
        shortcuts={{ file: desktopBrain, agents: desktopBrain || offersAgentSetup }}
        onDismiss={() => store.dismiss()}
        onFinished={() => setCelebrating(false)}
      />
      {done < total ? <ProgressRing done={done} total={total} /> : null}
    </div>
  );
}

export function WorkspaceOnboardingCard({
  accountId,
  workspaceId,
  agentsStore,
}: {
  accountId: string;
  workspaceId: string;
  agentsStore?: OnboardingCardStore;
}) {
  const [store] = useState(() =>
    createOnboardingCardStore(
      localItem(ONBOARDING_CARD_STORAGE_KEY, workspaceStorageScope(accountId, workspaceId)),
    ),
  );
  const state = useOnboardingCardState(store);
  const settled = isOnboardingChecklistSettled(state);
  const open = isOnboardingChecklistOpen(state);
  const queries = shellQueries(accountId);
  const listed = useListedWorkspace(accountId, workspaceId);
  const canCreate = listed !== null && homeActionsShown([], listed).newBrain;
  const offersInvite = listed !== null && inviteOffered(listed);
  const invite = useWorkspaceInviteProgress(
    accountId,
    workspaceId,
    canCreate && offersInvite && open && !state.steps.invited,
  );
  useEffect(() => {
    if (invite === 'invited') store.markStepComplete('invited');
  }, [store, invite]);
  const inviteKnown = !offersInvite || state.steps.invited || invite !== 'reading';
  const brains = useQuery(queries.brains(workspaceId)).data;
  const watching = canCreate && !settled && !state.steps.file;
  const usage = useQuery({
    ...queries.workspaceUsage(workspaceId),
    enabled: watching,
    retryOnMount: false,
    refetchOnMount: (query) => query.state.status !== 'error',
  }).data?.usage;
  const place = { kind: 'cloud', workspaceId } as const;
  const openBrainFiles = useOpenBrainFileCount({ place, enabled: watching });
  const stored =
    usage === undefined
      ? null
      : PLAN_STORAGE_MEASURE_IDS.reduce((sum, measure) => sum + usage[measure].used, 0);
  const brainOpen = isOpenBrainIn(useShownBrain(), place);
  useRecordSeen(store, {
    brain: (brains?.items.length ?? 0) > 0 || (usage?.brainCount.used ?? 0) > 0,
    file: (stored ?? 0) > 0 || (openBrainFiles ?? 0) > 0,
    noFiles:
      canCreate && brains !== undefined && stored === 0 && (!brainOpen || openBrainFiles === 0),
  });
  if (!canCreate || !inviteKnown) return null;
  return (
    <ShellOnboardingChecklist
      store={store}
      agentsStore={agentsStore}
      invited={offersInvite ? state.steps.invited : null}
    />
  );
}

const THIS_DEVICE: OpenBrainPlace = { kind: 'local' };

export function ThisDeviceOnboardingCard({
  store = thisDeviceOnboardingStore,
}: {
  store?: OnboardingCardStore;
}) {
  const state = useOnboardingCardState(store);
  const migrating = useEarlierVersionContent();
  const watching = !isOnboardingChecklistSettled(state) && !state.steps.file;
  const { brains } = useThisComputerBrains();
  const brainCount = brains === null || 'tryAgain' in brains ? null : brains.length;
  const openBrainFiles = useOpenBrainFileCount({ place: THIS_DEVICE, enabled: watching });
  const brainOpen = useShownBrain()?.kind === 'local';
  useRecordSeen(store, {
    brain: brainOpen || (brainCount ?? 0) > 0,
    file: (openBrainFiles ?? 0) > 0,
    noFiles: deviceChecklistStarts({ brainCount, brainOpen, openBrainFiles }),
  });
  if (migrating !== false) return null;
  return <ShellOnboardingChecklist store={store} agentsStore={store} />;
}
