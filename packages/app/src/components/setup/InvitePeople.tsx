import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { type RefObject, useEffect, useId, useReducer, useRef } from 'react';
import { InvitationLinkCopyButton } from '@/components/copy/InvitationLinkCopyButton';
import { showFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Label } from '@/components/ui/base-label';
import { FieldError } from '@/components/ui/field';
import { TagPillInput } from '@/components/ui/tag-pill-input';
import { EMAIL_LIST_PARSING } from '@/lib/email-list';
import { isolatePath } from '@/lib/path-utils';
import { absoluteTime } from '@/lib/time-display';
import { emailDomain } from '@/lib/validate-email';
import { checkInviteEntry, type InviteEntryProblem } from './invite-entries';
import {
  batchEndsSession,
  INITIAL_INVITE_STEP,
  type InviteProblems,
  inviteDone,
  inviteOffline,
  inviteProblems,
  inviteSending,
  readInviteSubmission,
  transitionInviteStep,
} from './invite-step-state';
import {
  type InviteOutcome,
  type InviteResult,
  inviteNeedsRetry,
  sendWorkspaceInvitations,
} from './setup-workspace';

export interface InvitePeopleState {
  readonly entries: readonly string[];
  readonly setEntries: (entries: readonly string[]) => void;
  readonly entryProblem: (entry: string) => InviteEntryProblem | null;
  readonly problems: InviteProblems;
  readonly results: readonly InviteResult[];
  readonly ownDomain: string;
  readonly sending: boolean;
  readonly offline: boolean;
  readonly done: boolean;
  readonly send: () => Promise<void>;
}

export function useInvitePeople({
  api,
  workspaceId,
  ownEmail,
  field,
  onSignedOut,
}: {
  api: PublicApiClient;
  workspaceId: string;
  ownEmail: string;
  field: RefObject<HTMLInputElement | null>;
  onSignedOut: () => void;
}): InvitePeopleState {
  const { t } = useLingui();
  const ownDomain = emailDomain(ownEmail);
  const outcomeMessage = useOutcomeMessage(ownDomain);
  const [step, dispatch] = useReducer(transitionInviteStep, INITIAL_INVITE_STEP);
  const { entries } = step;
  const sending = inviteSending(step);
  const wasSending = useRef(false);

  useEffect(() => {
    const settled = wasSending.current && !sending;
    wasSending.current = sending;
    if (!settled || entries.length === 0) return;
    if (document.activeElement === null || document.activeElement === document.body)
      field.current?.focus();
  }, [sending, entries.length, field]);

  const send = async () => {
    const submission = readInviteSubmission(entries, ownEmail);
    if (submission.kind === 'refused') {
      dispatch({ kind: 'send-refused', refusal: submission.refusal });
      field.current?.focus();
      return;
    }
    const { emails } = submission;
    dispatch({ kind: 'send-started' });
    const sent = await sendWorkspaceInvitations(api, workspaceId, emails);
    if (batchEndsSession(sent)) {
      dispatch({ kind: 'session-ended' });
      onSignedOut();
      return;
    }
    for (const { email, outcome } of sent.results) {
      if (outcome.status === 'busy' || outcome.status === 'failed')
        showFailureToast(outcomeMessage(outcome, email));
      else if (
        inviteNeedsRetry(outcome) ||
        outcome.status === 'unconfirmed' ||
        outcome.status === 'not-emailed' ||
        outcome.status === 'email-unconfirmed'
      )
        showFailureToast(outcomeMessage(outcome, email), email);
    }
    if (sent.offline.length > 0)
      showFailureToast(t`You appear to be offline. Check your connection and try again.`);
    dispatch({ kind: 'batch-answered', emails, batch: sent });
  };

  return {
    entries,
    setEntries: (next) => dispatch({ kind: 'entries-edited', entries: next }),
    entryProblem: (entry) => checkInviteEntry(entry, ownEmail).problem,
    problems: inviteProblems(step, ownEmail),
    results: step.results,
    ownDomain,
    sending,
    offline: inviteOffline(step),
    done: inviteDone(step),
    send,
  };
}

function useRetryTime(): (iso: string) => string {
  const { i18n } = useLingui();
  return (iso) => absoluteTime(iso, i18n.locale, 'mediumDateTime') ?? '';
}

function useOutcomeMessage(ownDomain: string): (outcome: InviteOutcome, email: string) => string {
  const { t } = useLingui();
  const retryTime = useRetryTime();
  const limitMessage = (
    limit: Extract<InviteOutcome, { status: 'limit' }>['limit'],
    maximum: number,
    time: string,
  ): string => {
    switch (limit) {
      case 'workspace':
        return t`Not sent: this workspace reached its limit of ${maximum} invitations in 24 hours. Try again after ${time}.`;
      case 'email':
        return t`Not sent: this address reached its limit of ${maximum} invitations from this workspace in 24 hours. Try again after ${time}.`;
      case 'inviter':
        return t`Not sent: you reached your limit of ${maximum} invitations in 24 hours. Try again after ${time}.`;
    }
  };

  return (outcome: InviteOutcome, email: string) => {
    switch (outcome.status) {
      case 'sent':
        return t`Invitation created.`;
      case 'not-emailed':
        if (!outcome.invitationUrl) return t`Invitation created, but the email didn't send.`;
        return t`Invitation created, but the email didn't send. Copy the link to share it.`;
      case 'email-unconfirmed':
        if (!outcome.invitationUrl)
          return t`Invitation created, but OpenKnowledge couldn't confirm the email sent.`;
        return t`Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it.`;
      case 'unconfirmed':
        return t`Not confirmed: check Members in your workspace settings before you invite this address again.`;
      case 'limit':
        return limitMessage(outcome.limit, outcome.maximum, retryTime(outcome.retryAt));
      case 'already-invited':
        return t`Pending invite`;
      case 'already-member':
        return t`Already a member`;
      case 'gone':
        return t`This workspace is no longer available.`;
      case 'forbidden':
        return t`Not sent: you cannot invite people to this workspace.`;
      case 'refused': {
        const domain = isolatePath(`@${ownDomain}`);
        return t`Not sent: you can invite only ${domain} addresses.`;
      }
      case 'busy':
      case 'failed':
        return t`Couldn't send the invitation to ${email}. Try again.`;
    }
  };
}

export function InvitePeopleFields({
  invite,
  fieldRef,
}: {
  invite: InvitePeopleState;
  fieldRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useLingui();
  const outcomeMessage = useOutcomeMessage(invite.ownDomain);
  const ids = useId();
  const { problems, results, done, offline } = invite;

  const problemMessage = (entry: string, problem: InviteEntryProblem): string => {
    switch (problem) {
      case 'invalid':
        return t`${entry} is not a valid email address.`;
      case 'own-email':
        return t`${entry} is your own email address.`;
    }
  };

  const errorId = `${ids}-error`;
  const hasProblems = problems === 'empty' || problems.length > 0;

  return (
    <>
      <div aria-live="polite" className="empty:sr-only">
        {results.length > 0 ? (
          <ul className="flex flex-col gap-2 text-sm" data-testid="setup-invite-results">
            {results.map(({ email, outcome }) => (
              <li
                key={email}
                className="flex flex-col rounded-md border px-3 py-2"
                data-testid="setup-invite-result"
                data-status={outcome.status}
              >
                <span className="break-all font-medium">{email}</span>
                <span
                  className={
                    inviteNeedsRetry(outcome) ? 'text-destructive' : 'text-muted-foreground'
                  }
                >
                  {outcomeMessage(outcome, email)}
                </span>
                {(outcome.status === 'not-emailed' || outcome.status === 'email-unconfirmed') &&
                outcome.invitationUrl ? (
                  <div className="mt-1 flex">
                    <InvitationLinkCopyButton email={email} invitationUrl={outcome.invitationUrl} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {done ? null : (
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${ids}-emails`}>
            <Trans>Invitations</Trans>
          </Label>
          <TagPillInput
            ref={fieldRef}
            id={`${ids}-emails`}
            grammar="free-text"
            value={[...invite.entries]}
            onChange={(next) => invite.setEntries(next)}
            listParsing={EMAIL_LIST_PARSING}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            entryProblems={
              new Map(
                invite.entries.flatMap((entry) => {
                  const problem = invite.entryProblem(entry);
                  return problem === null ? [] : [[entry, problemMessage(entry, problem)] as const];
                }),
              )
            }
            placeholder={t`email@company.com, email2@company.com`}
            aria-invalid={hasProblems || undefined}
            aria-describedby={hasProblems ? `${ids}-hint ${errorId}` : `${ids}-hint`}
            disabled={invite.sending}
          />
          <p id={`${ids}-hint`} className="text-muted-foreground text-xs">
            <Trans>Press Enter or type a comma after each address, or paste a list.</Trans>
          </p>
          {hasProblems ? (
            <FieldError id={errorId} data-testid="setup-invite-problems">
              {problems === 'empty' ? (
                <span>
                  <Trans>Enter at least one email address, or skip for now.</Trans>
                </span>
              ) : (
                <ul className="flex flex-col gap-1">
                  {problems.map(({ entry, problem }) => (
                    <li key={`${problem}:${entry}`}>{problemMessage(entry, problem)}</li>
                  ))}
                </ul>
              )}
            </FieldError>
          ) : null}
        </div>
      )}
      {offline ? (
        <Alert variant="destructive" data-testid="setup-invite-offline">
          <AlertDescription>
            <Trans>You appear to be offline. Check your connection and try again.</Trans>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}
