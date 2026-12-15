import {
  classifyPublicApiError,
  type PublicApiOutputs,
  REASON,
} from '@inkeep/openknowledge-core/public-api';
import {
  checkoutKeepsTrial,
  knownPlanPricePeriod,
  knownWorkspaceKind,
  NO_BILLING_ACCOUNT_REASON,
  type PlanPricePeriod,
} from '@inkeep/openknowledge-core/public-api-values';
import { plural, t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRightIcon, CircleAlertIcon, InfoIcon } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationCancel,
  ConfirmationFailureLine,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertButton, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Badge } from '@/components/ui/base-badge';
import { Button, buttonVariants } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/base-dialog';
import {
  RadioGroupItem,
  RowRadioGroup,
  SegmentedRadioGroup,
  SegmentedRadioItem,
} from '@/components/ui/base-radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { TextLink } from '@/components/ui/text-link';
import { SeatBillingInfo } from '@/components/workspace-plan/SeatBillingInfo';
import { TrialLine } from '@/components/workspace-plan/WorkspacePlan';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import { billingTrialChangeOptions } from '@/lib/data/billing-trial-actions';
import { isTransientFailure } from '@/lib/data/resource-error';
import { managesWorkspaceBilling } from '@/lib/data/settings-access';
import {
  type SettingsLayerScope,
  settingsKeys,
  settingsScopeKey,
  workspaceReads,
} from '@/lib/data/settings-keys';
import {
  planOffersReadOptions,
  planReadOptions,
  workspaceActiveMembersReadOptions,
  workspaceListReadOptions,
  workspaceReadOptions,
  workspaceUsageReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { messageContent, type ProseMessage } from '@/lib/named-message';
import { monthlyPrice, type OfferedPrice, offeredPrice, workspaceOffer } from '@/lib/plan-offers';
import { REASON_COPY } from '@/lib/reason-copy';
import { toDate } from '@/lib/time';
import { toast, toastId } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { workspaceStorageReading, workspaceUsageAnswer } from '@/lib/workspace-storage-notice';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
  SettingsRowValue,
} from '@/settings/kit/settings-action-row';
import {
  SETTINGS_ROW_BOX_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_TEXT_CLASS,
} from '@/settings/kit/settings-row-classes';
import {
  SettingsSectionLayout,
  SettingsSectionStack,
} from '@/settings/kit/settings-section-layout';
import {
  SettingsSearchLoading,
  SettingsSearchOmitted,
  SettingsSearchRow,
} from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import {
  type BillingActionEvent,
  type BillingActionFailed,
  type BillingActionState,
  type BillingActionSurface,
  type BillingActionTarget,
  billingActionBusy,
  billingActionFailureAt,
  billingActionPending,
  billingActionToast,
  checkoutRefusedAsSubscribed,
  IDLE_BILLING_ACTION,
  type StripeSessionFailure,
  stripePortalPending,
  transitionBillingAction,
  trialRestoreSettled,
} from './billing-action-state';
import {
  activeTrialEnd,
  type BillingArrival,
  type BillingPlan,
  type BillingStateKind,
  billingCheckoutHref,
  billingDate,
  billingState,
  changedBilledSeats,
  isSubscribed,
  leftTrialEnd,
  minorUnitAmount,
  onFreePlan,
  onTrial,
  paidPlanIsFree,
  planLimit,
  type WorkspaceBillingView,
  workspaceAccessOf,
} from './billing-view';
import { PlanChoices, type PlanPrice } from './PlanChoices';

const READ_INTERVAL_MS = 2_000;
const CONFIRM_CEILING_MS = 30_000;
const READ_CEILING_MS = 60_000;

type WorkspacePage = PublicApiOutputs['workspaces']['list'];
type WorkspaceEntry = WorkspacePage['items'][number];
type Workspace = PublicApiOutputs['workspaces']['get'];
type BillingPrice = OfferedPrice;
type StripeSession = 'checkout' | 'portal';
type ReturnStatus = 'idle' | 'confirming' | 'confirmed' | 'slow' | 'failed';
type PlanChange =
  | { readonly state: 'card-added' | 'paid' }
  | { readonly state: 'trial'; readonly trialEndsAt: string };

interface PeriodChoice {
  readonly period: PlanPricePeriod;
  readonly choose: (period: PlanPricePeriod) => void;
}

interface TrialRejoin {
  readonly until: string;
  readonly pending: boolean;
  readonly start: () => void;
}

export interface WorkspaceBillingSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly returned: BillingArrival | null;
  readonly clearReturn: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly leave?: (url: string) => void;
  readonly browserBillingUrl?: string | null;
  readonly membersLink: ReactNode;
  readonly storageRow: ReactNode;
}

function leaveForStripe(url: string) {
  window.location.assign(url);
}

function replaceWithStripe(url: string) {
  window.location.replace(url);
}

export function WorkspaceBillingPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-16" />
          <SettingsActionGroup>
            <SettingsActionRowSkeleton />
            <SettingsActionRowSkeleton value="short" />
            <SettingsActionRowSkeleton value="short" />
          </SettingsActionGroup>
        </div>
        <div className="flex flex-col gap-4">
          <Skeleton className="h-5 w-24" />
          <SettingsActionGroup>
            <SettingsActionRowSkeleton value="short" />
            <SettingsActionRowSkeleton />
          </SettingsActionGroup>
        </div>
      </div>
    </SettingsSearchLoading>
  );
}

export function WorkspaceBillingSection({
  host,
  scope,
  returned,
  clearReturn,
  unavailable,
  leave = leaveForStripe,
  browserBillingUrl = null,
  membersLink,
  storageRow,
}: WorkspaceBillingSectionProps) {
  const [capturedReturn] = useState(returned);
  const checkoutOnArrival = browserBillingUrl === null && capturedReturn?.kind === 'checkout-start';
  const checkoutPeriod =
    capturedReturn?.kind === 'checkout-start' ? capturedReturn.period : 'month';
  const pricedSeats =
    capturedReturn?.kind === 'checkout-cancelled' ? capturedReturn.pricedSeats : null;
  useEffect(() => {
    if (returned !== null) clearReturn();
  }, [returned, clearReturn]);
  const list = useQuery(workspaceListReadOptions(host, scope));
  const listed = list.data?.items.find((candidate) => candidate.id === scope.workspaceId);
  const offers = useQuery(planOffersReadOptions(host, scope));
  const preview = useQuery({
    ...workspaceUsageReadOptions(host, scope),
    enabled: listed !== undefined,
  });
  const entry = preview.data;
  const managesBilling = entry !== undefined && managesWorkspaceBilling(entry);
  const basePlanId = entry?.basePlanId ?? null;
  const offeredBasePlan =
    basePlanId === null ? undefined : offers.data?.plans.find((plan) => plan.id === basePlanId);
  const retiredBasePlan = useQuery({
    ...planReadOptions(host, scope, basePlanId ?? ''),
    enabled: basePlanId !== null && offers.data !== undefined && offeredBasePlan === undefined,
  });
  const basePlan =
    entry === undefined
      ? undefined
      : entry.basePlanId === null
        ? null
        : (offeredBasePlan ?? retiredBasePlan.data);
  const kind = entry === undefined ? undefined : knownWorkspaceKind(entry.kind);
  const offer =
    kind === undefined || offers.data === undefined || basePlan === undefined
      ? undefined
      : workspaceOffer(offers.data, kind, basePlan);
  const seatBilled = offer?.paid.perSeat === true;
  const members = useQuery({
    ...workspaceActiveMembersReadOptions(async () => host, scope),
    enabled: seatBilled,
  });
  const canConfirm =
    entry === undefined && listed !== undefined ? managesWorkspaceBilling(listed) : managesBilling;
  const confirmation = useBillingReturn(
    host,
    scope,
    canConfirm && browserBillingUrl === null && capturedReturn?.kind === 'checkout-success',
    entry,
  );
  if (list.data === undefined)
    return list.isError ? (
      unavailable({ retry: () => void list.refetch() })
    ) : (
      <WorkspaceBillingPlaceholder />
    );
  if (listed === undefined) return unavailable({ retry: () => void list.refetch() });
  if (preview.isError) {
    const { status, source } = classifyPublicApiError(preview.error);
    if (entry === undefined || !isTransientFailure({ status: status ?? null, source }))
      return unavailable({ retry: () => void preview.refetch() });
  }
  if (entry === undefined || offer === undefined)
    return offers.isError ||
      retiredBasePlan.isError ||
      (entry !== undefined && kind === undefined) ? (
      unavailable({
        retry: () => {
          void offers.refetch();
          void preview.refetch();
          if (retiredBasePlan.isError) void retiredBasePlan.refetch();
        },
      })
    ) : (
      <WorkspaceBillingPlaceholder />
    );
  const seats = !seatBilled ? null : (members.data?.items.length ?? null);
  if (seatBilled && seats === null)
    return members.isError ? (
      unavailable({ retry: () => void members.refetch() })
    ) : (
      <WorkspaceBillingPlaceholder />
    );
  const shown =
    confirmation.workspace !== null && !isSubscribed(entry) ? confirmation.workspace : entry;
  return (
    <BillingPage
      host={host}
      scope={scope}
      entry={shown}
      details={{ plan: shown.plan, trial: shown.trial, billing: shown.billing, plans: offer }}
      seats={seats}
      managesBilling={managesBilling}
      leave={leave}
      browserBillingUrl={managesBilling ? browserBillingUrl : null}
      checkoutOnArrival={checkoutOnArrival}
      checkoutPeriod={checkoutPeriod}
      pricedSeats={pricedSeats}
      membersLink={membersLink}
      storageRow={storageRow}
      returnStatus={confirmation.status}
      returnPolling={confirmation.polling}
      confirmAgain={confirmation.again}
    />
  );
}

const CLOCK_TICK_MS = 60_000;

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function useBillingReturn(
  host: SettingsWriteHost,
  scope: SettingsLayerScope<'workspace'>,
  confirming: boolean,
  billingWorkspace: WorkspaceEntry | undefined,
) {
  const queryClient = useQueryClient();
  const { i18n } = useLingui();
  const [windowStart, setWindowStart] = useState(() => Date.now());
  const [expiredWindow, setExpiredWindow] = useState<number | null>(null);
  const [closedWindow, setClosedWindow] = useState<number | null>(null);
  useEffect(() => {
    if (!confirming) return;
    const slow = window.setTimeout(() => setExpiredWindow(windowStart), CONFIRM_CEILING_MS);
    const closed = window.setTimeout(() => setClosedWindow(windowStart), READ_CEILING_MS);
    return () => {
      window.clearTimeout(slow);
      window.clearTimeout(closed);
    };
  }, [confirming, windowStart]);
  const windowOpen = confirming && closedWindow !== windowStart;
  const subscribedWorkspace = (data: Workspace | undefined) =>
    data !== undefined && isSubscribed(data) ? data : null;
  const [confirmedWorkspace, setConfirmedWorkspace] = useState<Workspace | null>(null);
  const workspace = useQuery({
    ...workspaceReadOptions(host, scope),
    enabled: confirming && confirmedWorkspace === null,
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      windowOpen && subscribedWorkspace(query.state.data) === null ? READ_INTERVAL_MS : false,
  });
  const subscribed = subscribedWorkspace(workspace.data);
  const confirmed = confirmedWorkspace !== null || subscribed !== null;
  const onConfirmed = useEffectEvent((answer: Workspace) => {
    announceConfirmed(answer, i18n.locale);
    const keys = settingsKeys(scope.accountId);
    for (const queryKey of workspaceReads(scope.accountId))
      void queryClient.invalidateQueries({ queryKey });
    const brains = keys.brains(scope.workspaceId);
    void queryClient
      .cancelQueries({ queryKey: brains })
      .then(() => queryClient.invalidateQueries({ queryKey: brains }));
  });
  useEffect(() => {
    if (!confirming || subscribed === null || confirmedWorkspace !== null) return;
    setConfirmedWorkspace(subscribed);
    onConfirmed(subscribed);
  }, [confirming, subscribed, confirmedWorkspace]);
  const billingShowsSubscription = billingWorkspace !== undefined && isSubscribed(billingWorkspace);
  const [billingCaughtUp, setBillingCaughtUp] = useState(false);
  useEffect(() => {
    if (confirmedWorkspace !== null && billingShowsSubscription) setBillingCaughtUp(true);
  }, [confirmedWorkspace, billingShowsSubscription]);
  const status: ReturnStatus = !confirming
    ? 'idle'
    : confirmed
      ? 'confirmed'
      : expiredWindow !== windowStart
        ? 'confirming'
        : workspace.isError
          ? 'failed'
          : 'slow';
  return {
    status,
    workspace: confirming && !billingCaughtUp ? (confirmedWorkspace ?? subscribed) : null,
    polling: windowOpen && !confirmed,
    again: () => {
      setWindowStart(Date.now());
      void workspace.refetch();
    },
  };
}

function announceConfirmed(
  answer: Pick<WorkspaceEntry, 'plan' | 'trial' | 'billing'>,
  locale: string,
) {
  const plan = answer.plan.name ?? answer.plan.id;
  const dueAt = answer.billing?.nextCharge?.dueAt;
  const firstBill = dueAt === undefined ? null : billingDate(dueAt, locale);
  toast.show({
    title:
      activeTrialEnd(answer.trial) === null
        ? t`Upgraded to ${plan}.`
        : firstBill === null
          ? t`Card added.`
          : t`Card added. Your next bill is on ${firstBill}.`,
    tone: 'success',
    id: toastId('workspace-billing-confirmed'),
  });
}

type StripeSessionRequest = (
  | { readonly action: 'checkout'; readonly period: PlanPricePeriod }
  | { readonly action: 'portal'; readonly switchTo: 'year' | null }
) & { readonly navigation: 'assign' | 'replace' };

function useStripeSessions(host: SettingsWriteHost, scope: SettingsLayerScope<'workspace'>) {
  const shownWorkspace = useRef<string | null>(scope.workspaceId);
  useEffect(() => {
    shownWorkspace.current = scope.workspaceId;
    return () => {
      shownWorkspace.current = null;
    };
  }, [scope.workspaceId]);
  return useMutation({
    mutationKey: [...settingsScopeKey(scope), 'billing-session'],
    mutationFn: async (request: StripeSessionRequest) => {
      const { workspaceId } = scope;
      const portal = (switchTo: 'year' | null) =>
        host.accountApi.workspaces.billing.portal.create({
          workspaceId,
          ...(switchTo === null ? {} : { switchTo }),
        });
      if (request.action === 'portal') return portal(request.switchTo);
      try {
        return await host.accountApi.workspaces.billing.checkout.create({
          workspaceId,
          period: request.period,
        });
      } catch (error) {
        if (!checkoutRefusedAsSubscribed(error) || shownWorkspace.current !== workspaceId)
          throw error;
        return portal(null);
      }
    },
    retry: false,
  });
}

const RESTORED: BillingActionEvent = { kind: 'page-restored' };

function stripeSessionMessage(reason: StripeSessionFailure, switching: boolean): string {
  switch (reason) {
    case REASON.billing_not_configured:
      return t(REASON_COPY.billing_not_configured());
    case REASON.period_not_offered:
      return switching
        ? t`Annual billing isn't available right now.`
        : t`This billing period can't be bought right now. Choose the other one.`;
    case REASON.switch_after_trial:
      return t`You can switch to annual billing when your trial ends.`;
    case REASON.not_switchable:
      return t`This subscription can't switch to annual billing right now.`;
    case NO_BILLING_ACCOUNT_REASON:
      return t`Add a card first.`;
    case 'forbidden':
      return t`Only owners can manage billing.`;
    case 'unavailable':
      return t`Couldn't open Stripe. Try again.`;
    default:
      return reason satisfies never;
  }
}

function billingActionMessage(failed: BillingActionFailed | null, offered: string): string | null {
  if (failed === null) return null;
  switch (failed.action) {
    case 'checkout':
      return stripeSessionMessage(failed.reason, false);
    case 'portal':
      return stripeSessionMessage(failed.reason, failed.from === 'switch');
    case 'trial-end': {
      const { fallback } = failed;
      if (failed.reason === 'trial_ended')
        return t`The ${offered} trial has ended, so this workspace is already on ${fallback}.`;
      if (failed.reason === 'paid_subscription') return t`This workspace now has a paid plan.`;
      if (failed.reason === 'no_free_plan') return t`This workspace has no free plan to switch to.`;
      return t`Couldn't switch to ${fallback}. Try again.`;
    }
    case 'trial-restore':
      if (failed.reason === 'trial_ended') return t`The ${offered} trial has ended.`;
      if (failed.reason === 'paid_subscription') return t`This workspace now has a paid plan.`;
      if (failed.reason === 'no_free_plan')
        return t`This workspace has no free plan, so it can't go back to the ${offered} trial.`;
      return t`Couldn't go back to the ${offered} trial. Try again.`;
    default:
      return failed satisfies never;
  }
}

function planChangeText(
  changed: Extract<BillingActionState, { readonly kind: 'changed' }>,
  offeredName: string,
  locale: string,
): string {
  if (changed.action === 'trial-end') {
    const fallbackName = changed.fallback;
    return t`Switched to ${fallbackName}.`;
  }
  const trialEnd = billingDate(changed.until, locale);
  return t`Back on the ${offeredName} trial until ${trialEnd}.`;
}

function BillingPage({
  host,
  scope,
  entry,
  details,
  seats,
  managesBilling,
  leave,
  browserBillingUrl,
  checkoutOnArrival,
  checkoutPeriod,
  pricedSeats,
  membersLink,
  storageRow,
  returnStatus,
  returnPolling,
  confirmAgain,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly entry: WorkspaceEntry;
  readonly details: WorkspaceBillingView;
  readonly seats: number | null;
  readonly managesBilling: boolean;
  readonly leave: (url: string) => void;
  readonly browserBillingUrl: string | null;
  readonly checkoutOnArrival: boolean;
  readonly checkoutPeriod: PlanPricePeriod;
  readonly pricedSeats: number | null;
  readonly membersLink: ReactNode;
  readonly storageRow: ReactNode;
  readonly returnStatus: ReturnStatus;
  readonly returnPolling: boolean;
  readonly confirmAgain: () => void;
}) {
  const { i18n } = useLingui();
  const now = useMinuteClock();
  const sessions = useStripeSessions(host, scope);
  const leaveTrial = useMutation(billingTrialChangeOptions(host, scope, 'left'));
  const rejoinTrial = useMutation(billingTrialChangeOptions(host, scope, 'active'));
  const [action, send] = useReducer(transitionBillingAction, IDLE_BILLING_ACTION);
  const busy = billingActionBusy(action);
  const state = billingState(details, workspaceAccessOf(entry), now);
  const hasCard = isSubscribed(details);
  const usage = useQuery(workspaceUsageReadOptions(host, scope));
  const storageStatus =
    usage.data === undefined
      ? undefined
      : workspaceStorageReading(scope.accountId, workspaceUsageAnswer(usage.data)).status;
  const showPlanLimits = hasCard && (storageStatus === 'near' || storageStatus === 'over');
  const planHeading = useRef<HTMLHeadingElement | null>(null);
  const freePlan = details.plans.free;
  const offeredName = details.plans.paid.name;
  const inlineFailure = useRef<HTMLSpanElement>(null);
  const failureAt = (surface: BillingActionSurface): ProseMessage | null => {
    const text = billingActionMessage(billingActionFailureAt(action, surface), offeredName);
    return text === null ? null : { text, rich: <span ref={inlineFailure}>{text}</span> };
  };
  const planChangeNotice =
    action.kind !== 'changed' ? '' : planChangeText(action, offeredName, i18n.locale);
  const canAddCard =
    managesBilling &&
    monthlyPrice(details.plans.paid) !== null &&
    (state === 'trial' || state === 'no-subscription' || state === 'read-only');
  const [chosenPeriod, choosePeriod] = useState(checkoutPeriod);
  const period = offeredPrice(details.plans.paid, chosenPeriod) === null ? 'month' : chosenPeriod;
  const chooseClearingCheckoutRefusal = (next: PlanPricePeriod) => {
    choosePeriod(next);
    if (
      action.kind === 'failed' &&
      action.action === 'checkout' &&
      action.reason === REASON.period_not_offered &&
      action.period !== next
    ) {
      clearFailureToast();
      send({ kind: 'dismissed' });
    }
  };
  const periodChoice =
    offeredPrice(details.plans.paid, 'year') === null
      ? null
      : { period, choose: chooseClearingCheckoutRefusal };
  const seatsSinceCheckout = canAddCard ? changedBilledSeats(seats, pricedSeats) : null;
  const restorableUntil =
    managesBilling && state === 'free' ? leftTrialEnd(details.trial, now) : null;
  const rejoinUntil = returnPolling ? null : restorableUntil;
  const rejoinSettled = trialRestoreSettled(action);
  const rejoinShown = rejoinUntil !== null;
  useEffect(() => {
    if (rejoinSettled && !rejoinShown && document.activeElement === document.body)
      planHeading.current?.focus();
  }, [rejoinSettled, rejoinShown]);
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) send(RESTORED);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  const dismiss = () => send({ kind: 'dismissed' });
  const start = (target: BillingActionTarget, run: () => void) => {
    if (busy) return;
    send({ kind: 'started', target });
    run();
  };
  const refused = (error: unknown) => send({ kind: 'refused', error });
  const openStripe = (
    target: Extract<BillingActionTarget, { readonly action: StripeSession }>,
    navigation: StripeSessionRequest['navigation'] = 'assign',
  ) =>
    start(target, () =>
      sessions.mutate(
        target.action === 'checkout'
          ? { action: 'checkout', period: target.period, navigation }
          : { action: 'portal', switchTo: target.from === 'switch' ? 'year' : null, navigation },
        {
          onSuccess: ({ url }) => {
            if (navigation === 'replace') replaceWithStripe(url);
            else leave(url);
            send({ kind: 'stripe-opened' });
          },
          onError: refused,
        },
      ),
    );
  const leaveTrialNow = (fallback: string, close: () => void) =>
    start({ action: 'trial-end', fallback }, () =>
      leaveTrial.mutate(undefined, {
        onSuccess: () => {
          close();
          send({ kind: 'trial-changed' });
        },
        onError: refused,
      }),
    );
  const rejoin: TrialRejoin | null =
    rejoinUntil === null
      ? null
      : {
          until: rejoinUntil,
          pending: billingActionPending(action, 'trial-restore'),
          start: () =>
            start({ action: 'trial-restore', until: rejoinUntil }, () =>
              rejoinTrial.mutate(undefined, {
                onSuccess: () => send({ kind: 'trial-changed' }),
                onError: refused,
              }),
            ),
        };
  const openCheckout = () => openStripe({ action: 'checkout', period });
  const openCheckoutOnArrival = useEffectEvent(() =>
    openStripe({ action: 'checkout', period }, 'replace'),
  );
  const checkoutStarted = useRef(false);
  useEffect(() => {
    if (!checkoutOnArrival || !canAddCard || checkoutStarted.current) return;
    checkoutStarted.current = true;
    openCheckoutOnArrival();
  }, [checkoutOnArrival, canAddCard]);
  const openPortal = () => openStripe({ action: 'portal', from: 'card' });
  const openPortalToChange = () => openStripe({ action: 'portal', from: 'change' });
  const switchPending = stripePortalPending(action, 'switch');
  const trialEndsAt = onTrial(details.trial, now) ? activeTrialEnd(details.trial) : null;
  const trialEndDate = toDate(trialEndsAt);
  const switchToYearly =
    managesBilling &&
    browserBillingUrl === null &&
    (state === 'paid' ||
      (state === 'card-added' && trialEndDate !== null && checkoutKeepsTrial(trialEndDate, now))) &&
    details.billing?.price?.period === 'month' &&
    offeredPrice(details.plans.paid, 'year') !== null
      ? () => openStripe({ action: 'portal', from: 'switch' })
      : null;
  const checkoutPending = billingActionPending(action, 'checkout');
  const portalPending = billingActionPending(action, 'portal') && !switchPending;
  const changeFailure = failureAt('change');
  const nothingToChoose = paidPlanIsFree(details);
  const plansShown = state === 'free' && freePlan !== null && !nothingToChoose;
  const subscribed = state === 'card-added' || state === 'paid';
  const canChangePlan = managesBilling && freePlan !== null && !nothingToChoose;
  const changePlan = !canChangePlan ? null : browserBillingUrl !== null ? (
    state === 'trial' && trialEndsAt !== null ? (
      <BillingBrowserLink
        href={browserBillingUrl}
        variant="outline-mono"
        focusFallback={planHeading}
      >
        <Trans>Change plan</Trans>
      </BillingBrowserLink>
    ) : null
  ) : subscribed ? (
    <ChangePlanDialog
      key="after-subscribing"
      freePlan={freePlan}
      change={{ state }}
      details={details}
      busy={busy}
      pending={portalPending}
      failure={changeFailure}
      onOpen={dismiss}
      onLeave={openPortalToChange}
      planHeading={planHeading}
      locale={i18n.locale}
    />
  ) : state === 'trial' && trialEndsAt !== null && !returnPolling ? (
    <ChangePlanDialog
      key="during-trial"
      freePlan={freePlan}
      change={{ state, trialEndsAt }}
      details={details}
      busy={busy}
      pending={billingActionPending(action, 'trial-end')}
      failure={changeFailure}
      onOpen={dismiss}
      onLeave={(close) => leaveTrialNow(freePlan.name, close)}
      planHeading={planHeading}
      locale={i18n.locale}
    />
  ) : null;
  const cancellable =
    managesBilling && browserBillingUrl === null && freePlan === null && subscribed;
  const nextChargeDate = details.billing?.nextCharge?.dueAt ?? null;
  const failure = billingActionToast(action);
  const clearFailureToast = useFailureToast(
    billingActionMessage(failure, offeredName),
    inlineFailure,
  );
  if (
    checkoutOnArrival &&
    canAddCard &&
    (sessions.isIdle || (sessions.variables?.navigation === 'replace' && !sessions.isError))
  )
    return (
      <p role="status" className="flex items-center gap-2 text-1sm text-muted-foreground">
        <Spinner aria-hidden="true" />
        <Trans>Opening Stripe</Trans>
      </p>
    );
  return (
    <SettingsSectionStack>
      <SettingsSearchOmitted>
        <ReturnNotice status={returnStatus} confirmAgain={confirmAgain} />
        {seatsSinceCheckout === null ? null : <StoppedCheckoutNotice seats={seatsSinceCheckout} />}
        <p role="status" className="sr-only">
          {planChangeNotice}
        </p>
      </SettingsSearchOmitted>
      <SettingsSearchOmitted>
        <StateNote
          state={state}
          details={details}
          freePlan={freePlan}
          canUpdateCard={managesBilling}
          browserBillingUrl={browserBillingUrl}
          busy={busy}
          openPortal={openPortal}
        />
      </SettingsSearchOmitted>
      <PlanSections
        state={state}
        trialEndsAt={trialEndsAt}
        details={details}
        seats={seats}
        workspaceName={entry.name}
        managesBilling={managesBilling}
        canAddCard={canAddCard}
        browserBillingUrl={browserBillingUrl}
        busy={busy}
        checkoutPending={checkoutPending}
        openCheckout={openCheckout}
        period={period}
        periodChoice={periodChoice}
        portalPending={portalPending}
        openPortal={openPortal}
        switchToYearly={switchToYearly}
        switchPending={switchPending}
        switchFailure={failureAt('price')}
        changePlan={changePlan}
        failure={failureAt('plan-card')}
        freePlan={freePlan}
        plansShown={plansShown}
        showPlanLimits={showPlanLimits}
        membersLink={membersLink}
        storageRow={storageRow}
        headingRef={planHeading}
        locale={i18n.locale}
      />
      {plansShown ? (
        <PlansSection
          details={details}
          freePlan={freePlan}
          managesBilling={managesBilling}
          browserBillingUrl={browserBillingUrl}
          busy={busy}
          checkoutPending={checkoutPending}
          openCheckout={openCheckout}
          period={period}
          periodChoice={periodChoice}
          rejoin={rejoin}
          headingRef={planHeading}
          actionHeld={returnPolling && restorableUntil !== null}
          failure={failureAt('plans')}
          locale={i18n.locale}
        />
      ) : null}
      {cancellable ? (
        <BillingSubscriptionSection
          plan={details.plan.name ?? details.plan.id}
          endDate={nextChargeDate === null ? null : billingDate(nextChargeDate, i18n.locale)}
          busy={busy}
          pending={portalPending}
          failure={changeFailure}
          onOpen={dismiss}
          onCancel={openPortalToChange}
        />
      ) : null}
    </SettingsSectionStack>
  );
}

function ReturnNotice({
  status,
  confirmAgain,
}: {
  status: ReturnStatus;
  confirmAgain: () => void;
}) {
  const settled = status === 'slow' || status === 'failed';
  return (
    <>
      <p
        role="status"
        className={
          status === 'confirming'
            ? 'flex items-center gap-2 text-1sm text-muted-foreground'
            : 'sr-only'
        }
      >
        {status === 'confirming' ? (
          <>
            <Spinner aria-hidden="true" />
            <span>
              <Trans>Confirming your payment</Trans>
            </span>
          </>
        ) : null}
      </p>
      {settled ? (
        <Alert>
          <InfoIcon aria-hidden="true" />
          <AlertTitle>
            {status === 'failed' ? (
              <Trans>Couldn't check your payment.</Trans>
            ) : (
              <Trans>Our records don't show your payment yet.</Trans>
            )}
          </AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-2.5 [&_p:not(:last-child)]:mb-0">
            {status === 'slow' ? (
              <p>
                <Trans>It can take a moment to show here.</Trans>
              </p>
            ) : null}
            <AlertButton onClick={confirmAgain}>
              <Trans>Try again</Trans>
            </AlertButton>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

function StoppedCheckoutNotice({ seats }: { readonly seats: number }) {
  return (
    <Alert role="status">
      <InfoIcon aria-hidden="true" />
      <AlertTitle>
        <Trans>
          Nothing was charged. Someone joined or left this workspace while you were paying.
        </Trans>
      </AlertTitle>
      <AlertDescription>
        {plural(seats, {
          one: 'Add a card to pay for # seat.',
          other: 'Add a card to pay for # seats.',
        })}
      </AlertDescription>
    </Alert>
  );
}

function StateNote({
  state,
  details,
  freePlan,
  canUpdateCard,
  browserBillingUrl,
  busy,
  openPortal,
}: {
  state: BillingStateKind;
  details: WorkspaceBillingView;
  freePlan: BillingPlan | null;
  canUpdateCard: boolean;
  browserBillingUrl: string | null;
  busy: boolean;
  openPortal: () => void;
}) {
  const { i18n } = useLingui();
  const fallback = freePlan?.name;
  const currentPlan = details.plan.name ?? details.plan.id;
  const scheduledEnd = details.billing?.endsAt ?? null;
  const scheduledEndDate = scheduledEnd === null ? null : billingDate(scheduledEnd, i18n.locale);
  if (state === 'payment-failed')
    return (
      <Alert variant="destructive">
        <CircleAlertIcon aria-hidden="true" />
        <AlertTitle>
          <Trans>Your last payment didn't go through.</Trans>
        </AlertTitle>
        <AlertDescription className="flex flex-col items-start gap-2.5 [&_p:not(:last-child)]:mb-0">
          {scheduledEndDate !== null ? (
            <p>
              <EndingSentence details={details} freePlan={freePlan} endDate={scheduledEndDate} />{' '}
              <Trans>
                Updating the card pays what is owed but does not keep {currentPlan} after that date.
              </Trans>
            </p>
          ) : (
            <p>
              {paidPlanIsFree(details) ? (
                <Trans>
                  Stripe will retry the card. If every retry fails, the subscription ends, and this
                  workspace stays on {fallback}, the free plan.
                </Trans>
              ) : freePlan !== null ? (
                <Trans>
                  Stripe will retry the card. If every retry fails, this workspace moves to{' '}
                  {fallback}, the free plan. Nothing is deleted.
                </Trans>
              ) : (
                <Trans>
                  Stripe will retry the card. Update it to keep {currentPlan}. If every retry fails,
                  the subscription ends and the workspace becomes read-only unless an owner
                  subscribes.
                </Trans>
              )}
            </p>
          )}
          {canUpdateCard ? (
            browserBillingUrl === null ? (
              <AlertButton disabled={busy} onClick={openPortal}>
                <Trans>Update card</Trans>
                <ArrowUpRightIcon aria-hidden="true" />
              </AlertButton>
            ) : (
              <BillingBrowserLink href={browserBillingUrl} variant="outline-mono">
                <Trans>Update card</Trans>
              </BillingBrowserLink>
            )
          ) : null}
        </AlertDescription>
      </Alert>
    );
  if (
    canUpdateCard &&
    (state === 'card-added' || state === 'paid') &&
    details.billing?.nextCharge === null
  )
    return (
      <Alert role="status">
        <InfoIcon aria-hidden="true" />
        <AlertTitle>
          <Trans>Next bill is unavailable.</Trans>
        </AlertTitle>
        <AlertDescription>
          <Trans>
            Your plan is shown without its next bill. Manage billing shows it in Stripe.
          </Trans>
        </AlertDescription>
      </Alert>
    );
  if (
    monthlyPrice(details.plans.paid) === null &&
    (state === 'trial' || state === 'free' || state === 'no-subscription' || state === 'read-only')
  ) {
    const offered = details.plans.paid.name;
    return (
      <Alert>
        <InfoIcon aria-hidden="true" />
        <AlertTitle>
          <Trans>{offered} can't be bought on this deployment yet.</Trans>
        </AlertTitle>
      </Alert>
    );
  }
  return null;
}

function EndingSentence({
  details,
  freePlan,
  endDate,
}: {
  details: WorkspaceBillingView;
  freePlan: BillingPlan | null;
  endDate: string;
}) {
  const plan = details.plan.name ?? details.plan.id;
  const fallback = freePlan?.name;
  const limit = freePlan === null ? null : planLimit(freePlan, 'brainCount');
  const brains = typeof limit === 'number' ? brainCount(limit) : null;
  return freePlan === null ? (
    <Trans>
      Ends on {endDate}. After that, the workspace is read-only until an owner subscribes.
    </Trans>
  ) : paidPlanIsFree(details) ? (
    <Trans>
      The subscription ends on {endDate}. After that, this workspace stays on {fallback}, the free
      plan.
    </Trans>
  ) : brains !== null ? (
    <Trans>
      {plan} ends on {endDate}. After that, this workspace moves to {fallback}, the free plan, which
      allows {brains}. Nothing is deleted.
    </Trans>
  ) : (
    <Trans>
      {plan} ends on {endDate}. After that, this workspace moves to {fallback}, the free plan.
      Nothing is deleted.
    </Trans>
  );
}

function brainCount(count: number): string {
  return plural(count, { one: '# brain', other: '# brains' });
}

function priceText(price: BillingPrice | null, locale: string): string | null {
  if (price === null || price.amount === null) return null;
  const amount = minorUnitAmount(price.amount, price.currency, locale);
  switch (knownPlanPricePeriod(price.period)) {
    case 'month':
      return price.perSeat ? t`${amount} per seat a month` : t`${amount} a month`;
    case 'year':
      return price.perSeat ? t`${amount} per seat a year` : t`${amount} a year`;
    case undefined:
      return null;
  }
}

function yearlySaving(
  monthly: BillingPrice | null,
  yearly: BillingPrice | null,
  locale: string,
): string | null {
  if (monthly?.amount == null || yearly?.amount == null) return null;
  if (monthly.currency !== yearly.currency || monthly.perSeat !== yearly.perSeat) return null;
  if (monthly.amount <= 0 || yearly.amount <= 0) return null;
  const exact = (1 - yearly.amount / (monthly.amount * 12)) * 100;
  if (exact < 1) return null;
  const saved = Math.min(Math.round(exact), 99);
  return new Intl.NumberFormat(locale || undefined, { style: 'percent' }).format(saved / 100);
}

function BillingPeriodChoice({
  choice,
  disabled,
}: {
  readonly choice: PeriodChoice;
  readonly disabled: boolean;
}) {
  const { t: translate } = useLingui();
  return (
    <SegmentedRadioGroup<PlanPricePeriod>
      aria-label={translate`Billing period`}
      value={choice.period}
      disabled={disabled}
      onValueChange={choice.choose}
    >
      <SegmentedRadioItem value="month">
        <Trans>Monthly</Trans>
      </SegmentedRadioItem>
      <SegmentedRadioItem value="year">
        <Trans>Yearly</Trans>
      </SegmentedRadioItem>
    </SegmentedRadioGroup>
  );
}

function ActionWithFailure({
  failure,
  children,
}: {
  readonly failure: ProseMessage | null;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex max-w-full flex-col items-end gap-1">
      {children}
      {failure === null ? null : (
        <p role="alert" className="text-end text-1sm text-destructive">
          {messageContent(failure)}
        </p>
      )}
    </div>
  );
}

function PeriodCheckoutRow({
  choice,
  prices,
  saving,
  trialNote,
  action,
  failure,
  disabled,
}: {
  readonly choice: PeriodChoice;
  readonly prices: Readonly<Record<PlanPricePeriod, string | null>>;
  readonly saving: string | null;
  readonly trialNote: boolean;
  readonly action: ReactNode;
  readonly failure: ProseMessage | null;
  readonly disabled: boolean;
}) {
  const { t: translate } = useLingui();
  const id = useId();
  const options = [
    { period: 'month', label: <Trans>Monthly</Trans>, saving: null },
    { period: 'year', label: <Trans>Yearly</Trans>, saving },
  ] as const;
  const noteId = `${id}-note`;
  const describedBy = (period: PlanPricePeriod, saved: string | null) =>
    saved === null ? `${id}-${period}-price` : `${id}-${period}-price ${id}-${period}-saving`;
  return (
    <SettingsSearchRow entry={null}>
      <RowRadioGroup<PlanPricePeriod>
        aria-label={translate`Billing period`}
        aria-describedby={trialNote ? noteId : undefined}
        value={choice.period}
        disabled={disabled}
        onValueChange={choice.choose}
      >
        {options.map(({ period, label, saving: saved }) => (
          <label
            key={period}
            htmlFor={`${id}-${period}-radio`}
            className={`group/period ${SETTINGS_ROW_BOX_CLASS} flex cursor-pointer items-start gap-3 has-data-checked:bg-primary/5 has-data-disabled:cursor-not-allowed has-data-disabled:opacity-50`}
          >
            <RadioGroupItem
              id={`${id}-${period}-radio`}
              value={period}
              aria-labelledby={`${id}-${period}`}
              aria-describedby={describedBy(period, saved)}
              className="mt-0.5"
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="flex flex-wrap items-center gap-1.5">
                <span
                  id={`${id}-${period}`}
                  className="text-sm leading-snug font-medium group-has-data-checked/period:text-primary"
                >
                  {label}
                </span>
                {saved === null ? null : (
                  <Badge variant="success" id={`${id}-${period}-saving`}>
                    <Trans>Save {saved}</Trans>
                  </Badge>
                )}
              </span>
              <span id={`${id}-${period}-price`} className={SETTINGS_ROW_DESCRIPTION_CLASS}>
                {prices[period] ?? <Trans>Price unavailable</Trans>}
              </span>
            </span>
          </label>
        ))}
      </RowRadioGroup>
      <div className={SETTINGS_ROW_CLASS}>
        <div className={SETTINGS_ROW_TEXT_CLASS}>
          {trialNote ? (
            <span id={noteId} className={SETTINGS_ROW_DESCRIPTION_CLASS}>
              <Trans>Nothing is charged until your trial ends.</Trans>
            </span>
          ) : null}
        </div>
        <ActionWithFailure failure={failure}>{action}</ActionWithFailure>
      </div>
    </SettingsSearchRow>
  );
}

function PlanSections({
  state,
  trialEndsAt,
  details,
  seats,
  workspaceName: workspace,
  managesBilling,
  canAddCard,
  browserBillingUrl,
  busy,
  checkoutPending,
  openCheckout,
  period,
  periodChoice,
  portalPending,
  openPortal,
  switchToYearly,
  switchPending,
  switchFailure,
  changePlan,
  failure,
  freePlan,
  plansShown,
  showPlanLimits,
  membersLink,
  storageRow,
  headingRef,
  locale,
}: {
  state: BillingStateKind;
  trialEndsAt: string | null;
  details: WorkspaceBillingView;
  seats: number | null;
  workspaceName: string;
  managesBilling: boolean;
  canAddCard: boolean;
  browserBillingUrl: string | null;
  busy: boolean;
  checkoutPending: boolean;
  openCheckout: () => void;
  period: PlanPricePeriod;
  periodChoice: PeriodChoice | null;
  portalPending: boolean;
  openPortal: () => void;
  switchToYearly: (() => void) | null;
  switchPending: boolean;
  switchFailure: ProseMessage | null;
  changePlan: ReactNode;
  failure: ProseMessage | null;
  freePlan: BillingPlan | null;
  plansShown: boolean;
  showPlanLimits: boolean;
  membersLink: ReactNode;
  storageRow: ReactNode;
  headingRef: RefObject<HTMLHeadingElement | null>;
  locale: string;
}) {
  const workspaceName = renderEntityName(workspace);
  const { t: translate } = useLingui();
  const paid = details.plans.paid;
  const plan = details.plan.name ?? details.plan.id;
  const managesSubscription =
    state === 'card-added' || state === 'paid' || state === 'payment-failed';
  const endsAt = details.billing?.endsAt ?? null;
  const endDate = endsAt === null ? null : billingDate(endsAt, locale);
  const choosesPeriod = canAddCard && periodChoice !== null;
  const actionLabel = canAddCard ? (
    !choosesPeriod ? (
      <Trans>Add a card</Trans>
    ) : period === 'year' ? (
      <Trans>Continue with yearly</Trans>
    ) : (
      <Trans>Continue with monthly</Trans>
    )
  ) : state === 'ending' || (state === 'payment-failed' && endsAt !== null) ? (
    paidPlanIsFree(details) ? (
      <Trans>Keep subscription</Trans>
    ) : (
      <Trans>Keep {plan}</Trans>
    )
  ) : managesSubscription ? (
    <Trans>Manage billing</Trans>
  ) : null;
  const actionVariant = managesSubscription ? 'outline-mono' : 'default';
  const action =
    !managesBilling || actionLabel === null ? null : browserBillingUrl !== null ? (
      <BillingBrowserLink
        href={canAddCard ? billingCheckoutHref(browserBillingUrl, period) : browserBillingUrl}
        focusFallback={headingRef}
      >
        {actionLabel}
      </BillingBrowserLink>
    ) : (
      <SessionButton
        pending={canAddCard ? checkoutPending : portalPending}
        focusFallback={headingRef}
        disabled={busy}
        onClick={canAddCard ? openCheckout : openPortal}
        variant={actionVariant}
      >
        {actionLabel}
      </SessionButton>
    );
  const fallback = freePlan?.name;
  const subscription = details.billing;
  const shownPrice = priceText(
    subscription !== null
      ? (subscription.price ?? null)
      : canAddCard
        ? offeredPrice(paid, period)
        : monthlyPrice(paid),
    locale,
  );
  const trialEnd = trialEndsAt === null ? null : billingDate(trialEndsAt, locale);
  const nextCharge = details.billing?.nextCharge;
  const billAmount =
    nextCharge?.amount === undefined || nextCharge.amount === null || nextCharge.currency === null
      ? null
      : minorUnitAmount(nextCharge.amount, nextCharge.currency, locale);
  const nextBillDate =
    nextCharge === undefined || nextCharge === null ? null : billingDate(nextCharge.dueAt, locale);
  const billInHeader = (state === 'card-added' || state === 'paid') && nextBillDate !== null;
  const nextBillShown = billInHeader || (state === 'ending' && nextBillDate !== null);
  const limit = freePlan === null ? null : planLimit(freePlan, 'brainCount');
  const brains = typeof limit === 'number' ? brainCount(limit) : null;
  const tag =
    state === 'trial' ? (
      <Badge variant="primary">
        <Trans>Trial</Trans>
      </Badge>
    ) : state === 'paid' || state === 'card-added' || state === 'free' ? (
      <Badge variant="success">
        <Trans>Active</Trans>
      </Badge>
    ) : state === 'ending' ? (
      <Badge variant="warning">
        <Trans>Ending</Trans>
      </Badge>
    ) : state === 'no-subscription' ? (
      <Badge variant="warning">
        <Trans>No subscription</Trans>
      </Badge>
    ) : state === 'read-only' ? (
      <Badge variant="warning">
        <Trans>Read-only</Trans>
      </Badge>
    ) : null;
  const priceLine =
    shownPrice === null || state === 'free'
      ? null
      : state === 'trial'
        ? translate`${shownPrice} after the trial`
        : shownPrice;
  const brainLimit = planLimit(paid, 'brainCount');
  const stateSentence = billInHeader ? null : state === 'trial' &&
    trialEnd !== null &&
    trialEndsAt !== null ? (
    freePlan === null ? (
      monthlyPrice(paid) !== null ? (
        <Trans>
          Free until {trialEnd}. After that, the workspace is read-only until an owner subscribes.
        </Trans>
      ) : (
        <Trans>Free until {trialEnd}. After that, the workspace is read-only.</Trans>
      )
    ) : monthlyPrice(paid) !== null && !paidPlanIsFree(details) ? (
      <Trans>
        Free until {trialEnd}. After that, this workspace moves to{' '}
        <TextLink
          href={CLOUD_LINKS.comparePlans}
          external
          aria-label={translate`${fallback} (free), compare plans`}
          data-testid="billing-free-plan-link"
        >
          {fallback} (free)
        </TextLink>{' '}
        unless you add a card.
      </Trans>
    ) : (
      <TrialLine trialEndsAt={trialEndsAt} afterName={freePlan.name} />
    )
  ) : state === 'card-added' || state === 'paid' ? null : state === 'ending' ? (
    endDate === null ? (
      <Trans>Cancelled. There are no more charges.</Trans>
    ) : (
      <EndingSentence details={details} freePlan={freePlan} endDate={endDate} />
    )
  ) : state === 'read-only' ? (
    monthlyPrice(paid) !== null ? (
      <Trans>No one can edit this workspace until an owner subscribes.</Trans>
    ) : (
      <Trans>No one can edit this workspace.</Trans>
    )
  ) : state === 'free' && freePlan !== null ? (
    brains !== null ? (
      <Trans>
        {workspaceName} is on {fallback}, the free plan, which allows {brains}. Upgrade for
        unlimited brains and more storage.
      </Trans>
    ) : (
      <Trans>
        {workspaceName} is on {fallback}, the free plan.
      </Trans>
    )
  ) : null;
  const salesLink =
    !managesBilling ||
    freePlan !== null ||
    monthlyPrice(paid) === null ||
    !showPlanLimits ? null : (
      <TextLink href={CLOUD_LINKS.talkToSales}>
        <Trans>Talk to sales</Trans>
      </TextLink>
    );
  const headerAction = choosesPeriod ? null : action;
  const planActions =
    headerAction === null && changePlan === null ? null : (
      <ActionWithFailure failure={state === 'free' || choosesPeriod ? null : failure}>
        <div className="flex flex-wrap justify-end gap-2">
          {headerAction}
          {changePlan}
        </div>
      </ActionWithFailure>
    );
  return (
    <div className="contents" data-testid="billing-plan-card">
      <SettingsSectionLayout
        entry="billing.plan"
        searchUnit="whole"
        description={managesBilling ? undefined : translate`Only owners can manage billing.`}
      >
        <SettingsActionGroup>
          <SettingsActionRow entry={null} action={planActions}>
            <div className="flex flex-wrap items-center gap-2">
              <h3
                ref={headingRef}
                tabIndex={-1}
                className="rounded-sm text-sm leading-snug font-medium outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                {state === 'free' && freePlan !== null
                  ? freePlan.name
                  : state === 'read-only'
                    ? paid.name
                    : plan}
              </h3>
              {tag}
            </div>
            {stateSentence === null && salesLink === null ? null : (
              <span className={SETTINGS_ROW_DESCRIPTION_CLASS}>
                {stateSentence} {salesLink}
              </span>
            )}
          </SettingsActionRow>
          {canAddCard && periodChoice !== null ? (
            <PeriodCheckoutRow
              choice={periodChoice}
              prices={{
                month: priceText(offeredPrice(paid, 'month'), locale),
                year: priceText(offeredPrice(paid, 'year'), locale),
              }}
              saving={yearlySaving(offeredPrice(paid, 'month'), offeredPrice(paid, 'year'), locale)}
              trialNote={state === 'trial'}
              action={action}
              failure={failure}
              disabled={busy}
            />
          ) : priceLine === null ? null : switchToYearly !== null ? (
            <SettingsActionRow
              entry={null}
              action={
                <ActionWithFailure failure={switchFailure}>
                  <SessionButton
                    pending={switchPending}
                    focusFallback={headingRef}
                    disabled={busy}
                    onClick={switchToYearly}
                    variant="outline-mono"
                  >
                    <Trans>Switch to annual</Trans>
                  </SessionButton>
                </ActionWithFailure>
              }
            >
              <SettingsRowLabel label={<Trans>Price</Trans>} description={priceLine} />
            </SettingsActionRow>
          ) : (
            <SettingsReadOnlyRow entry={null} label={<Trans>Price</Trans>}>
              {priceLine}
            </SettingsReadOnlyRow>
          )}
          {seats === null || state === 'free' || onFreePlan(details) ? null : (
            <SeatsRow members={seats} membersLink={membersLink} trialEnd={trialEnd} />
          )}
          {nextBillShown ? (
            <SettingsReadOnlyRow
              entry={null}
              label={<Trans>Next bill</Trans>}
              description={billAmount === null ? undefined : nextBillDate}
            >
              {billAmount ?? nextBillDate}
            </SettingsReadOnlyRow>
          ) : null}
        </SettingsActionGroup>
      </SettingsSectionLayout>
      {showPlanLimits ? (
        <SettingsSectionLayout entry="billing.planLimits">
          <SettingsActionGroup>
            {plansShown || brainLimit === undefined ? null : (
              <SettingsReadOnlyRow entry="billing.brainsLimit">
                {brainLimit === null ? (
                  <Trans>Unlimited</Trans>
                ) : (
                  new Intl.NumberFormat(locale).format(brainLimit)
                )}
              </SettingsReadOnlyRow>
            )}
            {storageRow}
          </SettingsActionGroup>
        </SettingsSectionLayout>
      ) : null}
    </div>
  );
}

function usePlanActionRef<T extends HTMLElement>(focusFallback?: RefObject<HTMLElement | null>) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const action = ref.current;
    return () => {
      if (action === document.activeElement) focusFallback?.current?.focus();
    };
  }, [focusFallback]);
  return ref;
}

function BillingBrowserLink({
  href,
  focusFallback,
  variant = 'default',
  className,
  children,
}: {
  href: string;
  focusFallback?: RefObject<HTMLElement | null>;
  variant?: 'default' | 'outline-mono';
  className?: string;
  children: ReactNode;
}) {
  const descriptionId = useId();
  const linkRef = usePlanActionRef<HTMLAnchorElement>(focusFallback);
  return (
    <>
      <a
        ref={linkRef}
        className={cn(buttonVariants({ size: 'sm', variant }), className)}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-describedby={descriptionId}
        onClick={(event) => dispatchExternalLinkClick(event, href)}
      >
        {children}
        <ArrowUpRightIcon aria-hidden="true" />
      </a>
      <span id={descriptionId} className="sr-only">
        <Trans>Opens in your browser</Trans>
      </span>
    </>
  );
}

function SessionButton({
  pending,
  disabled,
  focusFallback,
  onClick,
  variant = 'default',
  className,
  children,
}: {
  pending: boolean;
  disabled: boolean;
  focusFallback?: RefObject<HTMLElement | null>;
  onClick: () => void;
  variant?: 'default' | 'outline-mono';
  className?: string;
  children: ReactNode;
}) {
  const buttonRef = usePlanActionRef<HTMLButtonElement>(focusFallback);
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant={variant}
      size="sm"
      className={className}
      disabled={disabled}
      focusableWhenDisabled={pending}
      aria-busy={pending || undefined}
      onClick={onClick}
    >
      {pending ? <Spinner aria-hidden="true" /> : null}
      {children}
      {pending ? null : <ArrowUpRightIcon aria-hidden="true" />}
    </Button>
  );
}

function freePrice(): PlanPrice {
  return { kind: 'free' };
}

function planPrice(price: BillingPrice | null, locale: string): PlanPrice {
  const period = price === null ? undefined : knownPlanPricePeriod(price.period);
  if (price === null || price.amount === null || period === undefined)
    return { kind: 'unavailable' };
  return {
    kind: 'recurring',
    amount: minorUnitAmount(price.amount, price.currency, locale),
    perSeat: price.perSeat === true,
    period,
  };
}

function freeTrialPrice(price: BillingPrice | null, locale: string): PlanPrice {
  if (price === null || price.amount === null) return { kind: 'unavailable' };
  return {
    kind: 'trial',
    zero: minorUnitAmount(0, price.currency, locale),
    amount: minorUnitAmount(price.amount, price.currency, locale),
    perSeat: price.perSeat === true,
  };
}

function PlansSection({
  details,
  freePlan,
  managesBilling,
  browserBillingUrl,
  busy,
  checkoutPending,
  openCheckout,
  period,
  periodChoice,
  rejoin,
  headingRef,
  actionHeld,
  failure,
  locale,
}: {
  details: WorkspaceBillingView;
  freePlan: BillingPlan;
  managesBilling: boolean;
  browserBillingUrl: string | null;
  busy: boolean;
  checkoutPending: boolean;
  openCheckout: () => void;
  period: PlanPricePeriod;
  periodChoice: PeriodChoice | null;
  rejoin: TrialRejoin | null;
  headingRef: RefObject<HTMLHeadingElement | null>;
  actionHeld: boolean;
  failure: ProseMessage | null;
  locale: string;
}) {
  const paid = details.plans.paid;
  const offeredName = paid.name;
  const upgrade = actionHeld ? null : rejoin !== null ? (
    browserBillingUrl === null ? (
      <RejoinTrialButton
        rejoin={rejoin}
        offeredName={offeredName}
        busy={busy}
        focusFallback={headingRef}
      />
    ) : (
      <BillingBrowserLink
        key="rejoin"
        href={browserBillingUrl}
        className="w-full"
        focusFallback={headingRef}
      >
        <Trans>Back to {offeredName} trial</Trans>
      </BillingBrowserLink>
    )
  ) : !managesBilling || monthlyPrice(paid) === null ? null : browserBillingUrl !== null ? (
    <BillingBrowserLink href={browserBillingUrl} className="w-full">
      <Trans>Upgrade to {offeredName}</Trans>
    </BillingBrowserLink>
  ) : (
    <SessionButton
      pending={checkoutPending}
      disabled={busy}
      onClick={openCheckout}
      className="w-full"
    >
      <Trans>Upgrade to {offeredName}</Trans>
    </SessionButton>
  );
  const trialEnd = rejoin === null ? null : billingDate(rejoin.until, locale);
  const choice =
    upgrade === null || rejoin !== null || browserBillingUrl !== null ? null : periodChoice;
  return (
    <SettingsSectionLayout entry="billing.plans" searchUnit="whole">
      <PlanChoices
        currentPlanId={freePlan.id}
        locale={locale}
        surface="background"
        choices={[
          { plan: freePlan, price: freePrice(), action: null, failure: null },
          {
            plan: paid,
            price:
              rejoin === null
                ? planPrice(offeredPrice(paid, choice === null ? 'month' : period), locale)
                : freeTrialPrice(monthlyPrice(paid), locale),
            action: upgrade,
            failure,
            ...(choice === null
              ? {}
              : { periodChoice: <BillingPeriodChoice choice={choice} disabled={busy} /> }),
            ...(trialEnd === null
              ? {}
              : {
                  tag: (
                    <Badge variant="primary">
                      <Trans>Free trial until {trialEnd}</Trans>
                    </Badge>
                  ),
                }),
          },
        ]}
      />
    </SettingsSectionLayout>
  );
}

function RejoinTrialButton({
  rejoin,
  offeredName,
  busy,
  focusFallback,
}: {
  rejoin: TrialRejoin;
  offeredName: string;
  busy: boolean;
  focusFallback: RefObject<HTMLElement | null>;
}) {
  const noteId = useId();
  const buttonRef = usePlanActionRef<HTMLButtonElement>(focusFallback);
  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        size="sm"
        className="w-full"
        disabled={busy}
        focusableWhenDisabled={rejoin.pending}
        aria-busy={rejoin.pending || undefined}
        aria-describedby={noteId}
        onClick={rejoin.start}
      >
        {rejoin.pending ? <Spinner aria-hidden="true" /> : null}
        <span>
          <Trans>Back to {offeredName} trial</Trans>
        </span>
      </Button>
      <p id={noteId} className="text-center text-xs leading-4 text-muted-foreground">
        <Trans>No card needed</Trans>
      </p>
    </>
  );
}

function ChangePlanDialog({
  freePlan,
  change,
  details,
  busy,
  pending,
  failure,
  onOpen,
  onLeave,
  planHeading,
  locale,
}: {
  freePlan: BillingPlan;
  change: PlanChange;
  details: WorkspaceBillingView;
  busy: boolean;
  pending: boolean;
  failure: ProseMessage | null;
  onOpen: () => void;
  onLeave: (close: () => void) => void;
  planHeading: RefObject<HTMLHeadingElement | null>;
  locale: string;
}) {
  const [open, setOpen] = useState(false);
  const closedByOwner = useRef(false);
  const triggerRef = usePlanActionRef<HTMLButtonElement>(planHeading);
  const plan = details.plan.name ?? details.plan.id;
  const endsAt = details.billing?.nextCharge?.dueAt ?? activeTrialEnd(details.trial);
  const endDate = endsAt === null ? null : billingDate(endsAt, locale);
  const popup = useRef<HTMLDivElement | null>(null);
  const fallbackName = freePlan.name;
  const inApp = change.state === 'trial';
  const locked = inApp && pending;
  const close = () => setOpen(false);
  const leave = inApp ? (
    <Button
      type="button"
      variant="outline-mono"
      size="sm"
      className="w-full"
      disabled={busy}
      focusableWhenDisabled={pending}
      aria-busy={pending || undefined}
      onClick={() => onLeave(close)}
    >
      {pending ? <Spinner aria-hidden="true" /> : null}
      <span>
        <Trans>Switch to {fallbackName}</Trans>
      </span>
    </Button>
  ) : (
    <SessionButton
      pending={pending}
      disabled={busy}
      onClick={() => onLeave(close)}
      variant="outline-mono"
      className="w-full"
    >
      <Trans>Switch to {fallbackName}</Trans>
    </SessionButton>
  );
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && locked) return;
        closedByOwner.current = !next;
        setOpen(next);
        if (next) onOpen();
      }}
    >
      <DialogTrigger
        ref={triggerRef}
        disabled={busy}
        render={<Button type="button" variant="outline-mono" size="sm" />}
      >
        <Trans>Change plan</Trans>
      </DialogTrigger>
      <DialogContent
        ref={popup}
        initialFocus={popup}
        finalFocus={() => (closedByOwner.current ? true : planHeading.current)}
        closeDisabled={locked}
        className="sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Change plan</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>This workspace is on {plan}.</Trans>
          </DialogDescription>
        </DialogHeader>
        <SwitchToFallback
          change={change}
          details={details}
          freePlan={freePlan}
          plan={plan}
          endDate={endDate}
          leave={leave}
          failure={open ? failure : null}
          locale={locale}
        />
      </DialogContent>
    </Dialog>
  );
}

function SwitchToFallback({
  change,
  details,
  freePlan,
  plan,
  endDate,
  leave,
  failure,
  locale,
}: {
  change: PlanChange;
  details: WorkspaceBillingView;
  freePlan: BillingPlan;
  plan: string;
  endDate: string | null;
  leave: ReactNode;
  failure: ProseMessage | null;
  locale: string;
}) {
  const fallbackName = freePlan.name;
  const offeredName = details.plans.paid.name;
  const brainLimit = planLimit(freePlan, 'brainCount');
  const brains = typeof brainLimit === 'number' ? brainCount(brainLimit) : null;
  const trialEnd = change.state === 'trial' ? billingDate(change.trialEndsAt, locale) : null;
  return (
    <>
      <PlanChoices
        currentPlanId={details.plan.id}
        locale={locale}
        surface="popover"
        choices={[
          { plan: freePlan, price: freePrice(), action: leave, failure },
          {
            plan: details.plans.paid,
            price: planPrice(
              change.state === 'trial'
                ? monthlyPrice(details.plans.paid)
                : (details.billing?.price ?? null),
              locale,
            ),
            action: null,
            failure: null,
            ...(change.state === 'trial'
              ? {
                  tag: (
                    <Badge variant="primary">
                      <Trans>Trial</Trans>
                    </Badge>
                  ),
                }
              : {}),
          },
        ]}
      />
      <p className="text-1sm text-muted-foreground">
        {trialEnd !== null ? (
          brains === null ? (
            <Trans>
              {fallbackName} starts as soon as you switch. You can go back to the {offeredName}{' '}
              trial until {trialEnd}, without a card.
            </Trans>
          ) : (
            <Trans>
              {fallbackName} starts as soon as you switch. Existing brains stay accessible, but you
              can't create a new one once you reach {brains}. You can go back to the {offeredName}{' '}
              trial until {trialEnd}, without a card.
            </Trans>
          )
        ) : endDate === null ? (
          <Trans>
            If you switch, {plan} stays until the end of this billing period, then this workspace
            moves to {fallbackName}. You'll finish the change in Stripe.
          </Trans>
        ) : change.state === 'card-added' ? (
          <Trans>
            If you switch, you won't be charged. {plan} stays until {endDate}, then this workspace
            moves to {fallbackName}. You'll finish the change in Stripe.
          </Trans>
        ) : (
          <Trans>
            If you switch, {plan} stays until {endDate}, then this workspace moves to {fallbackName}
            . You'll finish the change in Stripe.
          </Trans>
        )}
      </p>
    </>
  );
}

function CancelStep({ when, detail }: { readonly when: ReactNode; readonly detail: ReactNode }) {
  return (
    <li className="flex gap-3">
      <div className="flex flex-col items-center gap-1" aria-hidden="true">
        <span className="mt-1.5 size-2 shrink-0 rounded-full border border-muted-foreground" />
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-sm leading-snug font-medium">{when}</span>
        <span className={SETTINGS_ROW_DESCRIPTION_CLASS}>{detail}</span>
      </div>
    </li>
  );
}

function CancelPlanDialog({
  plan,
  endDate,
  pending,
  failure,
  onConfirm,
}: {
  readonly plan: string;
  readonly endDate: string | null;
  readonly pending: boolean;
  readonly failure: ProseMessage | null;
  readonly onConfirm: () => void;
}) {
  const { t: translate } = useLingui();
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{translate`Cancel ${plan}?`}</AlertDialogTitle>
        <AlertDialogDescription>
          <Trans>
            Nothing changes today, and you can keep {plan} until it ends. You'll finish in Stripe.
          </Trans>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <ConfirmationStatus pending={pending} label={translate`Opening Stripe`} />
      <ol className="flex flex-col">
        <CancelStep
          when={endDate === null ? <Trans>End of this billing period</Trans> : endDate}
          detail={
            <Trans>
              {plan} ends and the workspace becomes read-only unless an owner subscribes.
            </Trans>
          }
        />
      </ol>
      <ConfirmationFailureLine failure={failure} />
      <AlertDialogFooter>
        <ConfirmationCancel pending={pending}>
          <Trans>Keep {plan}</Trans>
        </ConfirmationCancel>
        <ConfirmationAction
          pending={pending}
          label={translate`Cancel in Stripe`}
          pendingLabel={translate`Opening Stripe`}
          variant="destructive"
          icon={<ArrowUpRightIcon aria-hidden="true" />}
          onConfirm={onConfirm}
        />
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

function BillingSubscriptionSection({
  plan,
  endDate,
  busy,
  pending,
  failure,
  onOpen,
  onCancel,
}: {
  readonly plan: string;
  readonly endDate: string | null;
  readonly busy: boolean;
  readonly pending: boolean;
  readonly failure: ProseMessage | null;
  readonly onOpen: () => void;
  readonly onCancel: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <SettingsSectionLayout entry="billing.subscription">
      <SettingsActionGroup>
        <SettingsActionRow
          entry="billing.cancelPlan"
          action={
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => {
                onOpen();
                setConfirming(true);
              }}
            >
              <Trans>Cancel plan</Trans>
            </Button>
          }
        >
          <SettingsRowLabel
            label={<Trans>Cancel {plan}</Trans>}
            description={
              endDate === null ? (
                <Trans>Stays active until this billing period ends</Trans>
              ) : (
                <Trans>Stays active until {endDate}</Trans>
              )
            }
          />
        </SettingsActionRow>
      </SettingsActionGroup>
      <Confirmation open={confirming} pending={pending} onOpenChange={setConfirming}>
        {confirming ? (
          <CancelPlanDialog
            plan={plan}
            endDate={endDate}
            pending={pending}
            failure={failure}
            onConfirm={onCancel}
          />
        ) : null}
      </Confirmation>
    </SettingsSectionLayout>
  );
}

function SeatsRow({
  members,
  membersLink,
  trialEnd,
}: {
  members: number;
  membersLink: ReactNode;
  trialEnd: string | null;
}) {
  return (
    <SettingsActionRow
      entry={null}
      action={
        <span className="flex items-center gap-3">
          <SettingsRowValue>{members}</SettingsRowValue>
          {membersLink}
        </span>
      }
    >
      <SettingsRowLabel
        label={
          <span className="inline-flex items-center gap-1">
            <Trans>Seats in use</Trans>
            <SeatBillingInfo>
              {trialEnd !== null ? (
                <Trans>
                  A seat is added when someone accepts an invite or joins with an approved email
                  domain. After the trial, each added seat is charged when the person joins,
                  prorated to the end of the billing period, and if that payment fails, they aren't
                  added. At each renewal, every seat is billed for the new period. Pending invites
                  aren't billed. Removing someone lowers the next renewal, with no refund.
                </Trans>
              ) : (
                <Trans>
                  A seat is added when someone accepts an invite or joins with an approved email
                  domain, and charged when they join for the rest of the billing period, prorated.
                  If that payment fails, they aren't added. At each renewal, every seat is billed
                  for the new period. Pending invites aren't billed. Removing someone lowers the
                  next renewal, with no refund.
                </Trans>
              )}
            </SeatBillingInfo>
          </span>
        }
        description={trialEnd === null ? undefined : <Trans>Seats are free until {trialEnd}</Trans>}
      />
    </SettingsActionRow>
  );
}
