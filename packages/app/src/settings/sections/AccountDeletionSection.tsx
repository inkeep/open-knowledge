import type { AccountDeletionWorkspaceDeletionBlocker } from '@inkeep/openknowledge-core/cloud-account-deletion';
import {
  BILLING_NOT_CONFIGURED_REASON,
  BRAIN_ACCESS_BLOCKED_REASON,
  WORKSPACE_DELETION_BRAIN_LIMIT,
  WORKSPACE_DELETION_LIMIT_REASON,
} from '@inkeep/openknowledge-core/public-api-values';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, ChevronRight } from 'lucide-react';
import { type ReactNode, type Ref, useEffect, useId, useReducer, useRef, useState } from 'react';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationCancel,
  ConfirmationFailure,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { EntityName, renderEntityNameList } from '@/components/entity-name';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { MailLink } from '@/components/MailLink';
import {
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
} from '@/components/ui/base-collapsible';
import { Field, FieldControl, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Spinner } from '@/components/ui/spinner';
import { TextLink, TextLinkButton } from '@/components/ui/text-link';
import { wholeMinuteAtOrAfter } from '@/components/welcome/welcome';
import { SUPPORT_EMAIL } from '@/lib/bug-report-support';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import {
  type AccountDeletionBlocker,
  type AccountDeletionPreview,
  type AccountDeletionSession,
  accountDeletionPreviewOptions,
  requestAccountDeletion,
  sendAccountDeletionCode,
} from '@/lib/data/account-deletion';
import { toDate } from '@/lib/time';
import { absoluteTime } from '@/lib/time-display';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsBrowserLink } from '@/settings/kit/settings-browser-link';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import {
  awaitsBlocker,
  type OwnedBrainRow,
  type OwnedWorkspaceRow,
  type Ownership,
  ownershipOf,
} from './account-deletion-ownership';
import {
  type AccountDeletionEvent,
  type AccountDeletionState,
  accountDeletionPending,
  type CodeRefusal,
  codeRequestable,
  type DeletionFailure,
  deletionRequestable,
  type ReviewedPreview,
  type WorkspacePick,
} from './account-deletion-state';
import {
  CLOSED_TRACKED_ACCOUNT_DELETION,
  trackAccountDeletionTransitions,
  transitionTrackedAccountDeletion,
} from './account-deletion-telemetry';
import { OwnerPicker } from './OwnerPicker';

const ACCOUNT_CANCELLATION_EMAIL = 'cancel@inkeep.com';

export type AccountDeletionPlace =
  | { readonly kind: 'brain-sharing'; readonly workspaceId: string; readonly brainId: string }
  | { readonly kind: 'account-workspaces' };

export interface AccountDeletionSectionProps {
  readonly accountId: string;
  readonly open: (place: AccountDeletionPlace) => void;
  readonly deleted: () => Promise<void>;
  readonly handlesAccountAnswer: (response: Response) => boolean;
  readonly browserUrl: string | null;
}

export function AccountDeletionSection({ browserUrl, ...here }: AccountDeletionSectionProps) {
  return browserUrl === null ? (
    <AccountDeletionHere {...here} />
  ) : (
    <AccountDeletionInBrowser href={browserUrl} />
  );
}

function AccountDeletionRow({
  action,
  children,
}: {
  readonly action: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <SettingsSectionLayout entry="profile.dangerZone">
      <SettingsActionGroup>
        <SettingsActionRow entry="profile.deleteAccount" action={action}>
          <SettingsRowLabel />
        </SettingsActionRow>
      </SettingsActionGroup>
      {children}
    </SettingsSectionLayout>
  );
}

function AccountDeletionInBrowser({ href }: { readonly href: string }) {
  const { t } = useLingui();
  return (
    <AccountDeletionRow
      action={
        <SettingsBrowserLink href={href} variant="destructive" aria-label={t`Delete account`}>
          <Trans>Delete</Trans>
        </SettingsBrowserLink>
      }
    />
  );
}

function AccountDeletionHere({
  accountId,
  open,
  deleted,
  handlesAccountAnswer,
}: Omit<AccountDeletionSectionProps, 'browserUrl'>) {
  const { t } = useLingui();
  const [{ state, label, cause }, dispatch] = useReducer(
    transitionTrackedAccountDeletion,
    CLOSED_TRACKED_ACCOUNT_DELETION,
  );
  const [tracker] = useState(() => trackAccountDeletionTransitions());
  useEffect(() => {
    if (cause !== null) tracker.enter(label, cause);
  }, [cause, label, tracker]);
  useEffect(() => () => tracker.unmounted(), [tracker]);
  const pending = accountDeletionPending(state);
  const finalFocus = useRef<HTMLButtonElement>(null);
  return (
    <AccountDeletionRow
      action={
        <Button
          ref={finalFocus}
          variant="destructive"
          size="sm"
          aria-label={t`Delete account`}
          onClick={() => dispatch({ kind: 'opened', at: Date.now() })}
        >
          <Trans>Delete</Trans>
        </Button>
      }
    >
      <Confirmation
        open={state.kind !== 'closed'}
        pending={pending}
        onOpenChange={(next) => {
          if (!next) dispatch({ kind: 'dismissed' });
        }}
      >
        {state.kind === 'closed' ? null : (
          <AccountDeletionDialog
            session={{ accountId, handlesAccountAnswer }}
            state={state}
            dispatch={dispatch}
            go={(place) => {
              dispatch({ kind: 'dismissed' });
              open(place);
            }}
            deleted={deleted}
            finalFocus={() => finalFocus.current}
          />
        )}
      </Confirmation>
    </AccountDeletionRow>
  );
}

type KnownBlocker = Exclude<AccountDeletionBlocker, { readonly reason: 'unrecognized' }>;

type OpenAccountDeletion = Exclude<AccountDeletionState, { readonly kind: 'closed' }>;

function AccountDeletionDialog({
  session,
  state,
  dispatch,
  go,
  deleted,
  finalFocus,
}: {
  readonly session: AccountDeletionSession;
  readonly state: OpenAccountDeletion;
  readonly dispatch: (event: AccountDeletionEvent) => void;
  readonly go: (place: AccountDeletionPlace) => void;
  readonly deleted: () => Promise<void>;
  readonly finalFocus: () => HTMLElement | null;
}) {
  const { t, i18n } = useLingui();
  const queryClient = useQueryClient();
  const previewRead = accountDeletionPreviewOptions(session);
  const preview = useQuery(previewRead);
  const codeInput = useRef<HTMLInputElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const leadId = useId();
  const sentToId = useId();
  const pending = accountDeletionPending(state);
  const focus = state.kind === 'leaving' ? null : state.focus;

  useEffect(() => {
    if (focus === null) return;
    switch (focus.target) {
      case 'code':
        codeInput.current?.focus();
        return;
      case 'code-selected':
        codeInput.current?.select();
        return;
      case 'notice':
        notice.current?.focus();
        return;
      default:
        return focus.target satisfies never;
    }
  }, [focus]);

  const retryTime = (at: string) => {
    const date = toDate(at);
    return date === null
      ? at
      : new Intl.DateTimeFormat(i18n.locale || undefined, { timeStyle: 'short' }).format(
          wholeMinuteAtOrAfter(date.getTime()),
        );
  };

  const failureMessage = (failure: DeletionFailure) => {
    switch (failure.kind) {
      case 'too-many-codes': {
        const time = retryTime(failure.retryAt);
        return t`Too many codes. Try again at ${time}.`;
      }
      case 'not-sent':
        return t`We couldn't send a code. Try again.`;
      case 'busy':
        return t`A workspace or brain change is still being applied. Try again in a moment.`;
      case 'failed':
        return t`Couldn't delete your account. Try again.`;
      case 'unconfirmed':
        return t`It isn't clear whether your account was deleted. Reload the page to check.`;
      default:
        return failure satisfies never;
    }
  };

  const refusalMessage = (refusal: CodeRefusal) => {
    switch (refusal.kind) {
      case 'wrong-code':
        return t`That code is not correct. Check the email and try again.`;
      case 'too-many-attempts':
        return t`Too many attempts. Resend a new code.`;
      case 'expired':
        return t`That code has expired. Resend a new code.`;
      case 'too-many-tries': {
        const time = retryTime(refusal.retryAt);
        return t`Too many wrong codes. Try again at ${time}.`;
      }
      default:
        return refusal satisfies never;
    }
  };

  const emailCode = async (reviewed: ReviewedPreview) => {
    if (!codeRequestable(state)) return;
    dispatch({ kind: 'code-requested' });
    const outcome = await sendAccountDeletionCode(session);
    if (outcome.kind === 'blocked') queryClient.setQueryData(previewRead.queryKey, outcome.preview);
    dispatch({ kind: 'code-answered', reviewed, outcome, at: Date.now() });
  };

  const confirmDeletion = async (reviewed: ReviewedPreview, code: string) => {
    if (!deletionRequestable(state)) return;
    dispatch({ kind: 'deletion-requested' });
    const outcome = await requestAccountDeletion(session, {
      code,
      digest: reviewed.digest,
      workspaces: [...reviewed.workspaces],
      brains: [...reviewed.brains],
    });
    if (outcome.kind === 'changed' || outcome.kind === 'blocked')
      queryClient.setQueryData(previewRead.queryKey, outcome.preview);
    dispatch({ kind: 'deletion-answered', outcome });
    if (outcome.kind === 'deleted') await deleted();
  };

  const title = t`Delete account?`;

  if (state.kind === 'entering' || state.kind === 'leaving') {
    const { reviewed, entry } = state;
    const email = reviewed.email;
    const note = state.kind === 'entering' ? state.note : null;
    const deleting = state.kind === 'leaving' || state.work === 'deleting';
    const resentTime =
      note?.kind === 'resent'
        ? new Intl.DateTimeFormat(i18n.locale || undefined, { timeStyle: 'medium' }).format(note.at)
        : '';
    return (
      <AlertDialogContent finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription id={sentToId}>
            <Trans>
              We sent a code to{' '}
              <bdi dir="ltr" translate="no" className="font-medium text-foreground wrap-anywhere">
                {email}
              </bdi>
              .
            </Trans>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ConfirmationStatus pending={deleting} label={t`Deleting`} />
        <form
          className="flex flex-col gap-4"
          aria-busy={pending}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void confirmDeletion(reviewed, entry.value);
          }}
        >
          <Field invalid={entry.rejected}>
            <FieldLabel>
              <Trans>Code</Trans>
            </FieldLabel>
            <FieldControl
              ref={codeInput}
              value={entry.value}
              onValueChange={(next) => dispatch({ kind: 'code-typed', value: next })}
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-describedby={sentToId}
              dir="ltr"
              spellCheck={false}
              readOnly={pending}
            />
            {note?.kind === 'refused' ? (
              <FieldError match>{refusalMessage(note.refusal)}</FieldError>
            ) : null}
          </Field>
          <p className="text-sm text-muted-foreground">
            <Trans>
              Didn't get it?{' '}
              <InlineButton pending={pending} onClick={() => void emailCode(reviewed)}>
                Resend code
              </InlineButton>
            </Trans>
          </p>
          <p
            role="status"
            className={note?.kind === 'resent' ? 'text-sm text-muted-foreground' : 'sr-only'}
          >
            {note?.kind === 'resent'
              ? t`We sent a new code at ${resentTime}. Codes from earlier emails no longer work.`
              : ''}
          </p>
          <ConfirmationFailure
            failure={note?.kind === 'failed' ? failureMessage(note.failure) : null}
          />
          {note?.kind === 'failed' && contactFor(note.failure) ? <ContactLine /> : null}
          <AlertDialogFooter>
            <ConfirmationCancel pending={pending}>
              <Trans>Cancel</Trans>
            </ConfirmationCancel>
            <ConfirmationAction
              type="submit"
              pending={deleting}
              available={deletionRequestable(state)}
              label={t`Delete account`}
              pendingLabel={t`Deleting`}
              variant="destructive"
            />
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    );
  }

  const data = preview.data;

  if (data === undefined || preview.isError)
    return (
      <AlertDialogContent ref={popup} initialFocus={popup} finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
        </AlertDialogHeader>
        {preview.isError ? (
          <>
            <p role="alert" className="text-sm text-destructive">
              <Trans>Couldn't check what deleting your account changes.</Trans>
            </p>
            <ContactLine />
          </>
        ) : (
          <div className="flex justify-center" aria-busy="true">
            <Spinner className="size-5" />
          </div>
        )}
        <AlertDialogFooter key="footer">
          <ConfirmationCancel pending={false}>
            <Trans>Cancel</Trans>
          </ConfirmationCancel>
          {preview.isError ? (
            <ConfirmationAction
              pending={preview.isFetching}
              label={t`Try again`}
              pendingLabel={t`Try again`}
              variant="outline"
              onConfirm={() => void preview.refetch()}
            />
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    );

  const ownership = ownershipOf(data, state.picks);
  const reviewed: ReviewedPreview = {
    email: data.email,
    digest: data.digest,
    ...ownership.request,
  };
  const blocked = data.blockers.length > 0;
  const onlyBusy = blocked && data.blockers.every(({ reason }) => reason === 'busy');
  const sending = state.work === 'sending-code';
  const ownsAlone = ownership.workspaces.length > 0 || ownership.brains.length > 0;
  return (
    <AlertDialogContent
      ref={popup}
      initialFocus={popup}
      finalFocus={finalFocus}
      className="sm:max-w-3xl"
      aria-describedby={leadId}
    >
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
      </AlertDialogHeader>
      <div className="-mx-6 flex min-h-0 flex-col gap-4 overflow-y-auto px-6 wrap-anywhere subtle-scrollbar">
        <p id={leadId} className="text-sm text-muted-foreground">
          {ownsAlone ? (
            <Trans>
              You will be signed out everywhere: web, desktop app, CLI and connected agents. Pick
              who takes over what only you own.
            </Trans>
          ) : (
            <Trans>
              You will be signed out everywhere: web, desktop app, CLI and connected agents.
            </Trans>
          )}
        </p>
        {state.notice === 'changed' ? (
          <p ref={notice} tabIndex={-1} className="text-sm font-medium outline-none">
            <Trans>
              What deleting your account changes is different now. Review it, then continue.
            </Trans>
          </p>
        ) : null}
        {blocked ? (
          <Blockers
            blockers={data.blockers}
            titleRef={state.notice === 'blocked' ? notice : undefined}
          />
        ) : null}
        {ownership.workspaces.length > 0 ? (
          <OwnedWorkspaces
            rows={ownership.workspaces}
            pending={pending}
            pick={(workspaceId, pick) => dispatch({ kind: 'workspace-picked', workspaceId, pick })}
          />
        ) : null}
        {ownership.brains.length > 0 ? (
          <OwnedBrains
            rows={ownership.brains}
            overLimit={ownership.overBrainLimit.length > 0}
            pending={pending}
            go={go}
            pick={(brainId, newOwnerId) => dispatch({ kind: 'brain-picked', brainId, newOwnerId })}
          />
        ) : null}
        {ownership.overBrainLimit.map((workspace) => (
          <BrainLimitNote key={workspace.workspaceId} name={workspace.name} />
        ))}
        {ownership.overWorkspaceDeletionLimit ? <WorkspaceDeletionLimitNote /> : null}
        <Notes preview={data} ownership={ownership} pending={pending} go={go} />
      </div>
      <ConfirmationStatus pending={sending} label={t`Email me a code`} />
      <ConfirmationFailure
        failure={state.failure === null ? null : failureMessage(state.failure)}
      />
      {state.failure !== null && contactFor(state.failure) ? <ContactLine /> : null}
      <AlertDialogFooter key="footer">
        <ConfirmationCancel pending={pending}>
          <Trans>Cancel</Trans>
        </ConfirmationCancel>
        {!blocked ? (
          state.sent !== null ? (
            <ConfirmationAction
              pending={false}
              available={ownership.complete}
              label={t`Continue`}
              pendingLabel={t`Continue`}
              variant="default"
              onConfirm={() => dispatch({ kind: 'continued', reviewed })}
            />
          ) : (
            <ConfirmationAction
              pending={sending}
              available={ownership.complete}
              label={t`Email me a code`}
              pendingLabel={t`Email me a code`}
              variant="destructive"
              onConfirm={() => void emailCode(reviewed)}
            />
          )
        ) : onlyBusy ? (
          <ConfirmationAction
            pending={preview.isFetching}
            label={t`Try again`}
            pendingLabel={t`Try again`}
            variant="outline"
            onConfirm={() => void preview.refetch()}
          />
        ) : null}
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}

function contactFor(failure: DeletionFailure): boolean {
  return failure.kind === 'not-sent' || failure.kind === 'failed';
}

function InlineButton({
  pending,
  onClick,
  children,
}: {
  readonly pending: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <TextLinkButton disabled={pending} focusableWhenDisabled onClick={onClick}>
      {children}
    </TextLinkButton>
  );
}

function ContactLine() {
  const cancelEmail = <MailLink address={ACCOUNT_CANCELLATION_EMAIL} />;
  return (
    <p className="text-sm text-muted-foreground">
      <Trans>
        If this keeps happening, email {cancelEmail} from the email address you sign in with.
      </Trans>
    </p>
  );
}

function OwnershipCard({
  icon,
  title,
  hint,
  summary,
  attention,
  children,
}: {
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly hint: ReactNode;
  readonly summary: string;
  readonly attention: boolean;
  readonly children: ReactNode;
}) {
  const titleId = useId();
  const [open, setOpen] = useState(attention);
  const [noticed, setNoticed] = useState(attention);
  if (attention !== noticed) {
    setNoticed(attention);
    if (attention) setOpen(true);
  }
  return (
    <CollapsibleCard open={open} onOpenChange={setOpen}>
      <CollapsibleCardTrigger>
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none rtl:-scale-x-100 rtl:group-data-panel-open:rotate-90"
        />
        <span className="shrink-0 text-muted-foreground">{icon}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-x-3 sm:flex-row sm:items-center">
          <span className="flex min-w-0 flex-1 flex-col">
            <span id={titleId} className="font-medium">
              {title}
            </span>
            <span className="text-muted-foreground">{hint}</span>
          </span>
          <span className="shrink-0 text-muted-foreground sm:text-end">{summary}</span>
        </span>
      </CollapsibleCardTrigger>
      <CollapsibleCardContent>
        <ul
          aria-labelledby={titleId}
          className="subtle-scrollbar max-h-80 divide-y overflow-y-auto"
        >
          {children}
        </ul>
      </CollapsibleCardContent>
    </CollapsibleCard>
  );
}

function OwnershipRow({
  icon,
  name,
  detail,
  note,
  children,
}: {
  readonly icon: ReactNode;
  readonly name: ReactNode;
  readonly detail: ReactNode;
  readonly note?: ReactNode;
  readonly children: (describedBy: string | undefined) => ReactNode;
}) {
  const noteId = useId();
  return (
    <li className="flex flex-col gap-1 px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap">
        <span className="shrink-0 text-muted-foreground">{icon}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{name}</span>
          <span className="truncate text-muted-foreground">{detail}</span>
        </span>
        <div className="w-full sm:w-56 sm:shrink-0">{children(note ? noteId : undefined)}</div>
      </div>
      {note ? (
        <p id={noteId} className="text-muted-foreground sm:ps-7">
          {note}
        </p>
      ) : null}
    </li>
  );
}

function OwnedWorkspaces({
  rows,
  pending,
  pick,
}: {
  readonly rows: readonly OwnedWorkspaceRow[];
  readonly pending: boolean;
  readonly pick: (workspaceId: string, pick: WorkspacePick) => void;
}) {
  const { t } = useLingui();
  const workspaceRoleLabel = useWorkspaceRoleLabel();
  const handOverSummary = useHandOverSummary();
  const needsOwnerSummary = useNeedsOwnerSummary();
  const open = rows.filter((row) => row.pick === null && !awaitsBlocker(row)).length;
  const blocked = rows.filter(awaitsBlocker).length;
  const handedOver = rows.filter((row) => row.pick?.kind === 'hand-over').length;
  const deleted = rows.filter((row) => row.pick?.kind === 'delete').length;
  const count = rows.length;
  const summary =
    open > 0
      ? needsOwnerSummary(open)
      : blocked > 0
        ? t`${plural(blocked, { one: "# can't be deleted yet", other: "# can't be deleted yet" })}`
        : handOverSummary(handedOver, deleted);
  return (
    <OwnershipCard
      icon={<Building2 aria-hidden="true" className="size-4" />}
      title={<Trans>Workspaces only you own · {count}</Trans>}
      hint={<Trans>Pick a new Owner for each, or delete it with your account</Trans>}
      summary={summary}
      attention={open > 0 || blocked > 0}
    >
      {rows.map((row) => {
        const others = row.members.length;
        const candidates = (admins: boolean) =>
          row.members.flatMap((member) =>
            (member.role === 'member') === admins
              ? []
              : [{ ...member, role: workspaceRoleLabel(member.role) }],
          );
        const workspaceName = row.name;
        return (
          <OwnershipRow
            key={row.workspaceId}
            icon={<Building2 aria-hidden="true" className="size-4" />}
            name={<EntityName>{row.name}</EntityName>}
            detail={
              others === 0 ? (
                <Trans>No other members</Trans>
              ) : (
                t`${plural(others, { one: '# other member', other: '# other members' })}`
              )
            }
            note={
              row.deletionBlocker === null ? null : (
                <WorkspaceDeletionBlocked blocker={row.deletionBlocker} />
              )
            }
          >
            {(describedBy) => (
              <OwnerPicker
                label={t`What happens to ${workspaceName}`}
                describedBy={describedBy}
                workspaceName={row.name}
                groups={[
                  {
                    key: 'admins',
                    label: t`Admins`,
                    people: candidates(true),
                  },
                  {
                    key: 'members',
                    label: t`Members`,
                    people: candidates(false),
                  },
                ]}
                choice={
                  row.pick === null
                    ? null
                    : row.pick.kind === 'delete'
                      ? { kind: 'delete' }
                      : { kind: 'owner', userId: row.pick.newOwnerId }
                }
                placeholder={others === 0 ? t`Choose` : t`Pick a new Owner`}
                deleteMuted={false}
                deleteDisabled={row.deletionBlocker !== null}
                disabled={pending}
                onPick={(choice) =>
                  pick(
                    row.workspaceId,
                    choice.kind === 'delete'
                      ? { kind: 'delete' }
                      : { kind: 'hand-over', newOwnerId: choice.userId },
                  )
                }
              />
            )}
          </OwnershipRow>
        );
      })}
    </OwnershipCard>
  );
}

function BrainLimitNote({ name }: { readonly name: string }) {
  const cancelEmail = <MailLink address={ACCOUNT_CANCELLATION_EMAIL} />;
  const workspace = <EntityName>{name}</EntityName>;
  const maximum = WORKSPACE_DELETION_BRAIN_LIMIT;
  return (
    <p className="text-sm">
      <Trans>
        More than {maximum} brains of {workspace} would be deleted with your account. Pick a new
        Owner for some of them, or email {cancelEmail} from the email address you sign in with.
      </Trans>
    </p>
  );
}

function WorkspaceDeletionLimitNote() {
  const cancelEmail = <MailLink address={ACCOUNT_CANCELLATION_EMAIL} />;
  const maximum = WORKSPACE_DELETION_BRAIN_LIMIT;
  return (
    <p className="text-sm">
      <Trans>
        The workspaces you chose to delete have more than {maximum} brains together. Pick a new
        Owner for some of them, or email {cancelEmail} from the email address you sign in with.
      </Trans>
    </p>
  );
}

function OwnedBrains({
  rows,
  overLimit,
  pending,
  go,
  pick,
}: {
  readonly rows: readonly OwnedBrainRow[];
  readonly overLimit: boolean;
  readonly pending: boolean;
  readonly go: (place: AccountDeletionPlace) => void;
  readonly pick: (brainId: string, newOwnerId: string | null) => void;
}) {
  const { t } = useLingui();
  const brainRoleLabel = useBrainRoleLabel();
  const workspaceRoleLabel = useWorkspaceRoleLabel();
  const handOverSummary = useHandOverSummary();
  const needsOwnerSummary = useNeedsOwnerSummary();
  const handedOver = rows.filter((row) => row.newOwnerId !== null).length;
  const dropped = rows.filter((row) => row.dropped).length;
  const deleted = rows.length - handedOver - dropped;
  const count = rows.length;
  const summary = dropped > 0 ? needsOwnerSummary(dropped) : handOverSummary(handedOver, deleted);
  return (
    <OwnershipCard
      icon={<BrainIcon aria-hidden="true" className="size-4" />}
      title={<Trans>Brains only you own · {count}</Trans>}
      hint={<Trans>Deleted with your account unless you pick a new Owner</Trans>}
      summary={summary}
      attention={overLimit || dropped > 0}
    >
      {rows.map((row) => {
        const brainName = row.name;
        const workspaceName = row.workspaceName;
        const workspace = <bdi translate="no">{row.workspaceName}</bdi>;
        const people = t`${plural(row.people, { one: '# person', other: '# people' })}`;
        return (
          <OwnershipRow
            key={row.brainId}
            icon={<BrainIcon aria-hidden="true" className="size-4" />}
            name={
              <InlineButton
                pending={pending}
                onClick={() =>
                  go({ kind: 'brain-sharing', workspaceId: row.workspaceId, brainId: row.brainId })
                }
              >
                <bdi translate="no">{row.name}</bdi>
              </InlineButton>
            }
            detail={
              row.people === 0 ? (
                <Trans>in {workspace}</Trans>
              ) : (
                <Trans>
                  in {workspace} · {people}
                </Trans>
              )
            }
            note={
              row.dropped ? (
                <Trans>
                  The new Owner you picked can't take it over anymore. Pick another, or delete it
                  with your account.
                </Trans>
              ) : null
            }
          >
            {(describedBy) => (
              <OwnerPicker
                label={t`What happens to ${brainName}`}
                describedBy={describedBy}
                workspaceName={row.workspaceName}
                groups={[
                  {
                    key: 'brain',
                    label: t`In ${brainName}`,
                    people: row.candidates.flatMap((candidate) =>
                      candidate.brainRole === null
                        ? []
                        : [{ ...candidate, role: brainRoleLabel(candidate.brainRole) }],
                    ),
                  },
                  {
                    key: 'workspace',
                    label: t`Others in ${workspaceName}`,
                    people: row.candidates.flatMap((candidate) =>
                      candidate.brainRole === null
                        ? [{ ...candidate, role: workspaceRoleLabel(candidate.workspaceRole) }]
                        : [],
                    ),
                  },
                ]}
                choice={
                  row.dropped
                    ? null
                    : row.newOwnerId === null
                      ? { kind: 'delete' }
                      : { kind: 'owner', userId: row.newOwnerId }
                }
                placeholder={t`Pick a new Owner`}
                deleteMuted
                deleteDisabled={false}
                disabled={pending}
                onPick={(choice) =>
                  pick(row.brainId, choice.kind === 'delete' ? null : choice.userId)
                }
              />
            )}
          </OwnershipRow>
        );
      })}
    </OwnershipCard>
  );
}

function useNeedsOwnerSummary() {
  const { t } = useLingui();
  return (open: number) =>
    t`${plural(open, { one: '# needs a new Owner', other: '# need a new Owner' })}`;
}

function useHandOverSummary() {
  const { t } = useLingui();
  return (handedOver: number, deleted: number) => {
    const parts = [
      handedOver > 0
        ? t`${plural(handedOver, { one: '# handed over', other: '# handed over' })}`
        : null,
      deleted > 0 || handedOver === 0
        ? t`${plural(deleted, { one: '# deleted', other: '# deleted' })}`
        : null,
    ];
    return parts.filter((part) => part !== null).join(' · ');
  };
}

function useWorkspaceRoleLabel() {
  const { t } = useLingui();
  return (role: 'owner' | 'admin' | 'member') => {
    switch (role) {
      case 'owner':
        return t`Owner`;
      case 'admin':
        return t`Admin`;
      case 'member':
        return t`Member`;
      default:
        return role satisfies never;
    }
  };
}

function WorkspaceDeletionBlocked({
  blocker,
}: {
  readonly blocker: AccountDeletionWorkspaceDeletionBlocker;
}) {
  const supportEmail = <MailLink address={SUPPORT_EMAIL} />;
  switch (blocker.reason) {
    case WORKSPACE_DELETION_LIMIT_REASON: {
      const maximum = blocker.maximum;
      return (
        <Trans>
          It has more than {maximum} brains, so it can't be deleted here. Contact {supportEmail}.
        </Trans>
      );
    }
    case BRAIN_ACCESS_BLOCKED_REASON:
      return (
        <Trans>
          An earlier access change to a brain in it needs a fix first, so it can't be deleted here.
          Contact {supportEmail}.
        </Trans>
      );
    case 'changes_pending':
      return (
        <Trans>
          Access changes in it are still being applied, so it can't be deleted right now. Try again
          in a few minutes.
        </Trans>
      );
    case 'setup_unfinished':
      return (
        <Trans>
          A brain in it is still being set up, so it can't be deleted right now. Try again once it's
          ready.
        </Trans>
      );
    case 'billing_unreadable':
      return (
        <Trans>
          Couldn't check its subscription, so it can't be deleted right now. Try again later, or
          contact {supportEmail}.
        </Trans>
      );
    case BILLING_NOT_CONFIGURED_REASON:
      return <Trans>Its subscription can't be cancelled here. Contact {supportEmail}.</Trans>;
    case 'unrecognized':
      return <Trans>It can't be deleted here. Contact {supportEmail}.</Trans>;
    default:
      return blocker satisfies never;
  }
}

function Notes({
  preview,
  ownership,
  pending,
  go,
}: {
  readonly preview: AccountDeletionPreview;
  readonly ownership: Ownership;
  readonly pending: boolean;
  readonly go: (place: AccountDeletionPlace) => void;
}) {
  const { t, i18n } = useLingui();
  const deleteOn = absoluteTime(preview.deleteAfter, i18n.locale, 'longDate') ?? '';
  const email = (
    <bdi dir="ltr" translate="no" className="font-medium text-foreground wrap-anywhere">
      {preview.email}
    </bdi>
  );
  const owned = new Set(
    ownership.workspaces.flatMap((row) =>
      row.pick?.kind === 'hand-over' ? [] : [row.workspaceId],
    ),
  );
  const names = (workspaces: readonly { name: string }[]) =>
    renderEntityNameList(
      workspaces.map((workspace) => workspace.name),
      i18n.locale,
    );
  const memberOf = preview.leavingWorkspaces.filter(
    (workspace) => workspace.role !== 'guest' && !owned.has(workspace.workspaceId),
  );
  const guestOf = preview.leavingWorkspaces.filter((workspace) => workspace.role === 'guest');
  const closing = preview.soleOwnedWorkspaces.filter((workspace) =>
    ownership.deletedWorkspaceIds.has(workspace.workspaceId),
  );
  const staying = preview.leavingWorkspaces.some(
    (workspace) =>
      workspace.role !== 'guest' && !ownership.deletedWorkspaceIds.has(workspace.workspaceId),
  );
  const personal = preview.personalWorkspaces;
  const count = personal.reduce((total, workspace) => total + workspace.brains.length, 0);
  const brainsDeleted =
    closing.length > 0 || count > 0 || ownership.brains.some((row) => row.newOwnerId === null);
  const brainCount = t`${plural(count, { one: '# brain', other: '# brains' })}`;
  const subscriptions = [...personal, ...closing].flatMap((workspace) =>
    workspace.subscription === null
      ? []
      : [
          {
            key: workspace.workspaceId,
            name: workspace.name,
            plan: workspace.subscription.planName,
          },
        ],
  );
  const personalNames = names(personal);
  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      {ownership.workspaces.some((row) => row.pick === null && !awaitsBlocker(row)) ? (
        <p>
          <Trans>Pick a new Owner for each workspace to continue.</Trans>
        </p>
      ) : null}
      {ownership.handsOver ? (
        <p>
          <Trans>
            New Owners take over when your account is deleted. Until then nothing changes.
          </Trans>
        </p>
      ) : null}
      {memberOf.length === 1 ? (
        <p>
          <Trans>You leave {names(memberOf)}. Its members can invite you back.</Trans>
        </p>
      ) : memberOf.length > 1 ? (
        <p>
          <Trans>You leave {names(memberOf)}. Their members can invite you back.</Trans>
        </p>
      ) : null}
      {guestOf.length > 0 ? (
        <p>
          <Trans>You lose the files shared with you in {names(guestOf)}.</Trans>
        </p>
      ) : null}
      {personal.length === 1 ? (
        <p>
          <Trans>
            Your Personal workspace and its {brainCount} close today and are deleted on {deleteOn}.
            Its published pages go offline today.
          </Trans>
        </p>
      ) : personal.length > 1 ? (
        <p>
          <Trans>
            Your Personal workspaces, {personalNames}, and their {brainCount} close today and are
            deleted on {deleteOn}. Their published pages go offline today.
          </Trans>
        </p>
      ) : null}
      {closing.length === 1 ? (
        <p>
          <Trans>
            {names(closing)} is deleted for everyone when your account is deleted, with its brains.
            Its published pages go offline.
          </Trans>
        </p>
      ) : closing.length > 1 ? (
        <p>
          <Trans>
            {names(closing)} are deleted for everyone when your account is deleted, with their
            brains. Their published pages go offline.
          </Trans>
        </p>
      ) : null}
      {subscriptions.map(({ key, name, plan }) => {
        const workspace = <EntityName>{name}</EntityName>;
        return (
          <p key={key}>
            {subscriptions.length > 1 ? (
              plan === null ? (
                <Trans>
                  The subscription of {workspace} ends today and won't renew. Any refund follows §7
                  of the{' '}
                  <TextLink href={CLOUD_LINKS.termsOfService} external>
                    Self-Serve Terms
                  </TextLink>
                  .
                </Trans>
              ) : (
                <Trans>
                  The <span className="font-medium text-foreground">{plan}</span> subscription of{' '}
                  {workspace} ends today and won't renew. Any refund follows §7 of the{' '}
                  <TextLink href={CLOUD_LINKS.termsOfService} external>
                    Self-Serve Terms
                  </TextLink>
                  .
                </Trans>
              )
            ) : plan === null ? (
              <Trans>
                Your subscription ends today and won't renew. Any refund follows §7 of the{' '}
                <TextLink href={CLOUD_LINKS.termsOfService} external>
                  Self-Serve Terms
                </TextLink>
                .
              </Trans>
            ) : (
              <Trans>
                Your <span className="font-medium text-foreground">{plan}</span> subscription ends
                today and won't renew. Any refund follows §7 of the{' '}
                <TextLink href={CLOUD_LINKS.termsOfService} external>
                  Self-Serve Terms
                </TextLink>
                .
              </Trans>
            )}
          </p>
        );
      })}
      {staying ? (
        <p>
          {brainsDeleted ? (
            <Trans>Pages and comments you wrote in other brains stay, with your name.</Trans>
          ) : (
            <Trans>Pages and comments you wrote stay, with your name.</Trans>
          )}
        </p>
      ) : null}
      <p>
        {personal.length === 0 ? (
          <Trans>You can come back by signing in with {email}.</Trans>
        ) : personal.length === 1 ? (
          <Trans>
            You can come back by signing in with {email}. Before {deleteOn}, that also brings back
            your Personal workspace.
          </Trans>
        ) : (
          <Trans>
            You can come back by signing in with {email}. Before {deleteOn}, that also brings back
            your Personal workspaces.
          </Trans>
        )}
        {closing.length > 0 ? (
          <span>
            {' '}
            <Trans>It doesn't bring back {names(closing)}.</Trans>
          </span>
        ) : null}
      </p>
      <p>
        {preview.leavingWorkspaces.length > 0 ? (
          <span>
            <Trans>
              Only want to leave a workspace?{' '}
              <InlineButton pending={pending} onClick={() => go({ kind: 'account-workspaces' })}>
                Go to Workspaces
              </InlineButton>
              .
            </Trans>{' '}
          </span>
        ) : null}
        <TextLink href={CLOUD_LINKS.accountDeletion} external>
          <Trans>How account deletion works</Trans>
        </TextLink>
      </p>
    </div>
  );
}

function Blockers({
  blockers,
  titleRef,
}: {
  readonly blockers: readonly AccountDeletionBlocker[];
  readonly titleRef: Ref<HTMLParagraphElement> | undefined;
}) {
  const known = blockers.filter(recognized);
  const cancelEmail = <MailLink address={ACCOUNT_CANCELLATION_EMAIL} />;
  const titleId = useId();
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
      <p id={titleId} ref={titleRef} tabIndex={-1} className="font-medium outline-none">
        <Trans>Your account can't be deleted yet.</Trans>
      </p>
      <ul aria-labelledby={titleId} className="flex list-disc flex-col gap-2 ps-5">
        {known.map((blocker) => (
          <li key={blockerKey(blocker)}>
            <BlockerRemedy blocker={blocker} />
          </li>
        ))}
        {known.length < blockers.length ? (
          <li>
            <Trans>
              Something else has to change before your account can be deleted. Email {cancelEmail}{' '}
              from the email address you sign in with.
            </Trans>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function recognized(blocker: AccountDeletionBlocker): blocker is KnownBlocker {
  return blocker.reason !== 'unrecognized';
}

function blockerKey(blocker: KnownBlocker): string {
  if ('workspace' in blocker) return `${blocker.reason}:${blocker.workspace.workspaceId}`;
  return blocker.reason;
}

function BlockerRemedy({ blocker }: { readonly blocker: KnownBlocker }) {
  const cancelEmail = <MailLink address={ACCOUNT_CANCELLATION_EMAIL} />;
  const supportEmail = <MailLink address={SUPPORT_EMAIL} />;
  switch (blocker.reason) {
    case WORKSPACE_DELETION_LIMIT_REASON: {
      const maximum = blocker.maximum;
      const workspace = <EntityName>{blocker.workspace.name}</EntityName>;
      return (
        <Trans>
          {workspace} has more than {maximum} brains. Delete some of them from each brain's settings
          first, or email {cancelEmail} from the email address you sign in with.
        </Trans>
      );
    }
    case 'busy':
      return <Trans>A brain you created is still being set up. Try again once it's ready.</Trans>;
    case 'billing_unreadable': {
      const workspace = <EntityName>{blocker.workspace.name}</EntityName>;
      return (
        <Trans>
          Couldn't check the subscription of {workspace}. Try again later, or contact {supportEmail}
          .
        </Trans>
      );
    }
    case BILLING_NOT_CONFIGURED_REASON: {
      const workspace = <EntityName>{blocker.workspace.name}</EntityName>;
      return (
        <Trans>
          The subscription of {workspace} can't be cancelled here. Contact {supportEmail}.
        </Trans>
      );
    }
    default:
      return blocker satisfies never;
  }
}
