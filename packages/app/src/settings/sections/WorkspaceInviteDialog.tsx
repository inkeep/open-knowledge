import {
  can,
  type ListedBrain,
  type PublicApiOutputs,
  readWorkspaceCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { ConfirmationFailure } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import {
  BrainAccessPicker,
  type BrainChoices,
  OpenToEveryoneNote,
} from '@/components/invite/BrainAccessPicker';
import { InviteeList, InviteeProblemAvatar, InviteeRow } from '@/components/invite/InviteeList';
import { PendingPersonAvatar, PersonRowAvatar } from '@/components/PersonRow';
import { Button } from '@/components/ui/base-button';
import {
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldControl, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import { InviteSeatNotice } from '@/components/workspace-plan/SeatBillingInfo';
import { canShareBrain, sharesEveryBrain } from '@/lib/data/brain-sharing';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { KnownWorkspace as WorkspaceEntry } from '@/lib/data/settings-reads';
import { workspaceBrainsReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  closesActionDialog,
  type InvitedBrainRole,
  type InvitedRole,
  invitationCreation,
  WorkspaceActionError,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import { hasEmailListSeparator, separateEmailDraft, splitEmailList } from '@/lib/email-list';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { insertAtSelection } from '@/lib/insert-at-selection';
import { announceInvitationsSent, type DeliveredInvitation } from '@/lib/invitation-email-toast';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { emailDomain, isInvitableEmail } from '@/lib/validate-email';
import { useInvitationFailure } from './invitation-failure';

type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
type PendingInvitation = Extract<ListedInvitation, { readonly kind: 'workspace' }>;

export interface InvitableMember {
  readonly name: string;
  readonly email: string;
  readonly image: string | null;
}

export type InviteRoster =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly retry: () => void }
  | {
      readonly kind: 'ready';
      readonly members: readonly { readonly user: InvitableMember }[];
      readonly invitations: readonly ListedInvitation[];
    };

interface Invitee {
  readonly key: string;
  readonly email: string;
  readonly role: InvitedRole;
  readonly brains: ReadonlyMap<string, InvitedBrainRole>;
  readonly failure: string | null;
}

type InviteeStanding =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invitable' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'member'; readonly member: InvitableMember }
  | { readonly kind: 'invited'; readonly resendable: boolean }
  | { readonly kind: 'outside-domain' };

export function unreadRoster(
  reads: readonly {
    readonly data: unknown;
    readonly isError: boolean;
    readonly refetch: () => unknown;
  }[],
): InviteRoster {
  return reads.some((read) => read.data === undefined && read.isError)
    ? {
        kind: 'failed',
        retry: () => {
          for (const read of reads) if (read.isError) void read.refetch();
        },
      }
    : { kind: 'loading' };
}

function pendingByEmail(
  invitations: readonly ListedInvitation[],
): ReadonlyMap<string, PendingInvitation> {
  return new Map(
    invitations
      .filter(
        (invitation): invitation is PendingInvitation =>
          invitation.kind === 'workspace' && invitation.status === 'pending',
      )
      .map((invitation) => [invitation.email.toLowerCase(), invitation]),
  );
}

function inviteeKey(email: string): string {
  return email.trim().toLowerCase();
}

function brainNameOrder(a: ListedBrain, b: ListedBrain): number {
  return a.name.localeCompare(b.name);
}

export function WorkspaceInviteForm({
  host,
  scope,
  workspace,
  roster,
  ownEmail,
  returningEmail,
  finalFocus,
  sent,
  failed,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly workspace: Pick<WorkspaceEntry, 'name' | 'billing' | 'plan' | 'trial' | 'capabilities'>;
  readonly roster: InviteRoster;
  readonly ownEmail: string | null;
  readonly returningEmail: string | null;
  readonly finalFocus: () => HTMLElement | null | true;
  readonly sent: () => void;
  readonly failed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useInvitationFailure();
  const field = useRef<HTMLInputElement>(null);
  const workspaceName = workspace.name;
  const capabilities = readWorkspaceCapabilities(workspace.capabilities);
  const managesMembers = can(capabilities, 'manageMembers');
  const offered = can(capabilities, 'inviteMembers');
  const goneId = useId();
  const ownDomain = managesMembers || ownEmail === null ? null : emailDomain(ownEmail);
  const [invitees, setInvitees] = useState<readonly Invitee[]>(() =>
    returningEmail === null ? [] : [newInvitee(returningEmail)],
  );
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [batchFailure, setBatchFailure] = useState<string | null>(null);
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const brains = useQuery(workspaceBrainsReadOptions(host, scope));
  const invitation = useMutation(workspaceActionOptions(host, invitationCreation, scope));
  const readyBrains = (brains.data?.items ?? []).filter((brain) => brain.status === 'ready');
  const shareable = readyBrains
    .filter((brain) => brain.audience !== 'team' && canShareBrain(brain))
    .toSorted(brainNameOrder);
  const openToEveryone = readyBrains
    .filter((brain) => brain.audience === 'team')
    .toSorted(brainNameOrder);
  const brainChoices: BrainChoices =
    brains.data === undefined
      ? brains.isError
        ? { kind: 'failed', retry: () => void brains.refetch() }
        : { kind: 'loading' }
      : { kind: 'ready', shareable, openToEveryone };
  const shownBrainIds = new Set(shareable.map((brain) => brain.id));
  const memberByEmail = new Map(
    (roster.kind === 'ready' ? roster.members : []).map(({ user }) => [
      inviteeKey(user.email),
      user,
    ]),
  );
  const pending = pendingByEmail(roster.kind === 'ready' ? roster.invitations : []);

  const standingOf = (invitee: Invitee): InviteeStanding => {
    const member = memberByEmail.get(invitee.key);
    if (member !== undefined) return { kind: 'member', member };
    if (!isInvitableEmail(invitee.email)) return { kind: 'invalid' };
    if (ownDomain !== null && emailDomain(invitee.email) !== ownDomain)
      return { kind: 'outside-domain' };
    const invited = pending.get(invitee.key);
    if (invited !== undefined)
      return {
        kind: 'invited',
        resendable:
          managesMembers &&
          sharesEveryBrain(
            invited.brains.map((brain) => brain.brainId),
            brains.data?.items,
          ),
      };
    if (refused.has(invitee.key)) return { kind: 'invited', resendable: false };
    if (roster.kind !== 'ready') return { kind: 'unknown' };
    return { kind: 'invitable' };
  };

  const add = (current: readonly Invitee[], entries: readonly string[]): readonly Invitee[] => {
    const known = new Set(current.map((invitee) => invitee.key));
    const added: Invitee[] = [];
    for (const entry of entries) {
      const key = inviteeKey(entry);
      if (key === '' || known.has(key)) continue;
      known.add(key);
      added.push(newInvitee(entry));
    }
    return [...current, ...added];
  };

  const commit = (entries: readonly string[]) => {
    setBatchFailure(null);
    setInvitees((current) => add(current, entries));
  };

  const update = (key: string, change: (invitee: Invitee) => Invitee) =>
    setInvitees((current) =>
      current.map((invitee) => (invitee.key === key ? change(invitee) : invitee)),
    );

  const pendingDraft = draft.trim();
  const listed = pendingDraft === '' ? invitees : add(invitees, [pendingDraft]);
  const invitable = listed.filter((invitee) => standingOf(invitee).kind === 'invitable');
  const returning =
    returningEmail !== null && listed.some((invitee) => invitee.key === inviteeKey(returningEmail));

  const send = async () => {
    if (sending || !offered) return;
    const batch = invitable;
    if (batch.length === 0) return;
    setInvitees(listed.map((invitee) => ({ ...invitee, failure: null })));
    setDraft('');
    setBatchFailure(null);
    setSending(true);
    const delivered: DeliveredInvitation[] = [];
    const failures = new Map<string, string>();
    const alreadyInvited: string[] = [];
    for (const invitee of batch) {
      try {
        const delivery = await invitation.mutateAsync({
          email: invitee.email,
          role: invitee.role,
          brains: [...invitee.brains]
            .filter(([brainId]) => shownBrainIds.has(brainId))
            .map(([brainId, role]) => ({ brainId, role })),
        });
        delivered.push({ email: invitee.email, delivery });
      } catch (error) {
        if (closesActionDialog(error)) {
          const message = failureMessage(error, invitationCreation.action, invitee.email);
          if (message !== null) toast.show({ title: message, tone: 'error' });
          announceInvitationsSent(delivered);
          failed();
          return;
        }
        if (error instanceof WorkspaceActionError && error.failure.kind === 'already-invited') {
          alreadyInvited.push(invitee.key);
          continue;
        }
        const message = failureMessage(error, invitationCreation.action, invitee.email);
        if (message !== null) failures.set(invitee.key, message);
      }
    }
    setSending(false);
    if (alreadyInvited.length > 0)
      setRefused((current) => new Set([...current, ...alreadyInvited]));
    announceInvitationsSent(delivered);
    const sentKeys = new Set(delivered.map((entry) => inviteeKey(entry.email)));
    if (failures.size === 0 && sentKeys.size === batch.length) {
      sent();
      return;
    }
    setInvitees((current) =>
      current
        .filter((invitee) => !sentKeys.has(invitee.key))
        .map((invitee) => ({ ...invitee, failure: failures.get(invitee.key) ?? null })),
    );
    if (failures.size === 0 && sentKeys.size + alreadyInvited.length < batch.length)
      setBatchFailure(
        t`It isn't clear whether every invite was sent. Send again: anyone already invited shows as already invited.`,
      );
  };

  const onDraftChange = (next: string) => {
    const { complete, draft: rest } = separateEmailDraft(next);
    if (complete.length > 0) commit(complete);
    setDraft(rest);
  };

  return (
    <DialogContent
      initialFocus={field}
      finalFocus={finalFocus}
      closeDisabled={sending}
      className="sm:max-w-xl"
    >
      <DialogHeader>
        <DialogTitle multiline>
          {renderLocalizedMessage(msg({ message: 'Invite people to {workspaceName}' }), {
            workspaceName: renderEntityName(workspaceName),
          })}
        </DialogTitle>
        {returning || (offered && ownDomain !== null) ? (
          <DialogDescription>
            {returning ? (
              <Trans>They'll regain workspace access after accepting this invitation.</Trans>
            ) : (
              <Trans>
                You can invite colleagues with an <span dir="ltr">@{ownDomain}</span> email address.
                They join as members.
              </Trans>
            )}
          </DialogDescription>
        ) : null}
        {offered ? <InviteSeatNotice workspace={workspace} /> : null}
      </DialogHeader>
      <p role="status" className="sr-only">
        {sending ? t`Sending` : ''}
      </p>
      <form
        className="flex min-h-0 flex-col gap-4"
        aria-busy={sending}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Field>
          <span className="flex items-baseline justify-between gap-4">
            <FieldLabel>
              <Trans>Add people by email</Trans>
            </FieldLabel>
            {listed.length > 0 ? (
              <span className="text-1sm text-muted-foreground">
                <Plural value={listed.length} one="# person" other="# people" />
              </span>
            ) : null}
          </span>
          <FieldControl
            ref={field}
            data-bug-report-draft=""
            type="email"
            value={draft}
            placeholder={t`name@company.com`}
            onValueChange={onDraftChange}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            disabled={sending}
            onKeyDown={(event) => {
              if (isImeCompositionKey(event) || event.key !== 'Enter') return;
              event.preventDefault();
              if (pendingDraft !== '') {
                commit(splitEmailList(pendingDraft));
                setDraft('');
                return;
              }
              void send();
            }}
            onPaste={(event) => {
              const pasted = event.clipboardData.getData('text');
              if (!hasEmailListSeparator(pasted)) return;
              event.preventDefault();
              commit(splitEmailList(insertAtSelection(event.currentTarget, draft, pasted)));
              setDraft('');
            }}
          />
        </Field>
        <InviteeList label={t`People to invite`} afterLastRemoved={field}>
          {invitees.map((invitee) => (
            <WorkspaceInviteeRow
              key={invitee.key}
              invitee={invitee}
              standing={standingOf(invitee)}
              workspaceName={workspaceName}
              ownDomain={ownDomain}
              managesMembers={managesMembers}
              brainChoices={brainChoices}
              host={host}
              accountId={scope.accountId}
              disabled={sending}
              change={(next) => update(invitee.key, next)}
              remove={() =>
                setInvitees((current) => current.filter((entry) => entry.key !== invitee.key))
              }
            />
          ))}
        </InviteeList>
        {roster.kind === 'failed' ? (
          <div role="alert" className="flex items-center gap-3 text-sm text-muted-foreground">
            <Trans>Couldn't load the people in this workspace.</Trans>
            <Button type="button" variant="outline" size="sm" onClick={roster.retry}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : roster.kind === 'loading' ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner aria-hidden="true" className="size-4" />
            <Trans>Loading</Trans>
          </p>
        ) : null}
        <OpenToEveryoneNote
          brains={brainChoices.kind === 'ready' ? openToEveryone : []}
          workspaceName={workspaceName}
        />
        <ConfirmationFailure failure={batchFailure} />
        <p id={goneId} aria-live="polite" className="text-sm text-destructive empty:sr-only">
          {offered ? null : (
            <span>
              <Trans>You can't invite people to this workspace now.</Trans>
            </span>
          )}
        </p>
        <DialogFooter className="mt-2">
          <DialogCancel disabled={sending}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <Button
            type="submit"
            disabled={sending || invitable.length === 0 || !offered}
            aria-describedby={offered ? undefined : goneId}
          >
            {sending ? (
              <>
                <Spinner aria-hidden="true" className="size-4" />{' '}
                <span>
                  <Trans>Sending</Trans>
                </span>
              </>
            ) : (
              <span>
                {invitable.length === 0 ? (
                  <Trans>Send invites</Trans>
                ) : (
                  <Plural value={invitable.length} one="Send # invite" other="Send # invites" />
                )}
              </span>
            )}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

function newInvitee(email: string): Invitee {
  return {
    key: inviteeKey(email),
    email: email.trim(),
    role: 'member',
    brains: new Map(),
    failure: null,
  };
}

function WorkspaceInviteeRow({
  invitee,
  standing,
  workspaceName,
  ownDomain,
  managesMembers,
  brainChoices,
  host,
  accountId,
  disabled,
  change,
  remove,
}: {
  readonly invitee: Invitee;
  readonly standing: InviteeStanding;
  readonly workspaceName: string;
  readonly ownDomain: string | null;
  readonly managesMembers: boolean;
  readonly brainChoices: BrainChoices;
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly disabled: boolean;
  readonly change: (next: (invitee: Invitee) => Invitee) => void;
  readonly remove: () => void;
}) {
  const { t } = useLingui();
  const roleLabel = useInvitedRoleLabel();
  const titleId = useId();
  const { email } = invitee;
  switch (standing.kind) {
    case 'unknown':
      return (
        <InviteeRow
          avatar={<PersonRowAvatar seed={email} name={email} image={null} />}
          title={email}
          detail={null}
          control={null}
          removeLabel={email}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'invalid':
      return (
        <InviteeRow
          avatar={<InviteeProblemAvatar />}
          title={email}
          detail={t`Not a valid email address`}
          problem
          control={null}
          removeLabel={email}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'member':
      return (
        <InviteeRow
          avatar={
            <PersonRowAvatar
              seed={standing.member.email}
              name={standing.member.name || standing.member.email}
              image={standing.member.image}
            />
          }
          title={standing.member.name || standing.member.email}
          detail={
            hasDistinctPersonDetail(standing.member.name, standing.member.email) ? (
              <span translate="no" dir="auto">
                {standing.member.email}
              </span>
            ) : null
          }
          control={
            <span className="text-1sm text-muted-foreground">
              {renderLocalizedMessage(msg({ message: 'Already in {workspaceName}' }), {
                workspaceName: renderEntityName(workspaceName),
              })}
            </span>
          }
          removeLabel={standing.member.name || standing.member.email}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'invited':
      return (
        <InviteeRow
          avatar={<PendingPersonAvatar email={email} />}
          title={email}
          detail={
            standing.resendable
              ? t`Already invited. You can resend it from Members.`
              : t`Already invited.`
          }
          control={null}
          removeLabel={email}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'outside-domain': {
      const domain = `@${ownDomain ?? ''}`;
      return (
        <InviteeRow
          avatar={<InviteeProblemAvatar />}
          title={email}
          detail={t`You can invite only people with an ${domain} email address.`}
          problem
          control={null}
          removeLabel={email}
          remove={remove}
          disabled={disabled}
        />
      );
    }
    case 'invitable':
      return (
        <InviteeRow
          avatar={<PersonRowAvatar seed={email} name={email} image={null} />}
          title={email}
          titleId={titleId}
          detail={
            invitee.failure !== null ? (
              <span role="alert">{invitee.failure}</span>
            ) : offersBrains(brainChoices) ? (
              <BrainAccessPicker
                email={email}
                workspaceName={workspaceName}
                describedBy={titleId}
                chosen={invitee.brains}
                choices={brainChoices}
                host={host}
                accountId={accountId}
                disabled={disabled}
                choose={(brainId, role) =>
                  change((current) => {
                    const brains = new Map(current.brains);
                    if (role === null) brains.delete(brainId);
                    else brains.set(brainId, role);
                    return { ...current, brains, failure: null };
                  })
                }
              />
            ) : null
          }
          problem={invitee.failure !== null}
          control={
            managesMembers ? (
              <Select<InvitedRole>
                value={invitee.role}
                onValueChange={(next) => {
                  if (next !== null) change((current) => ({ ...current, role: next }));
                }}
                disabled={disabled}
              >
                <SelectTrigger aria-label={t`Workspace role for ${email}`} className="w-28">
                  <SelectValue>{roleLabel(invitee.role)}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  {(['member', 'admin'] as const).map((choice) => (
                    <SelectItem key={choice} value={choice}>
                      {roleLabel(choice)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null
          }
          removeLabel={email}
          remove={remove}
          disabled={disabled}
        />
      );
  }
}

function useInvitedRoleLabel(): (role: InvitedRole) => string {
  const { t } = useLingui();
  return (role) => (role === 'admin' ? t`Admin` : t`Member`);
}

function offersBrains(choices: BrainChoices): boolean {
  return (
    choices.kind !== 'ready' || choices.shareable.length > 0 || choices.openToEveryone.length > 0
  );
}
