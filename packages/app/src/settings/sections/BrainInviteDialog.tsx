import {
  can,
  type OpenEnum,
  type PublicApiOutputs,
  readWorkspaceCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { msg, plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationCancel,
  ConfirmationDialogContent,
  ConfirmationFailure,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { renderEntityName, renderEntityNameList } from '@/components/entity-name';
import { InviteeList, InviteeProblemAvatar, InviteeRow } from '@/components/invite/InviteeList';
import { InviteSearchField, type InviteSearchGroup } from '@/components/invite/InviteSearchField';
import { PeopleOption } from '@/components/PeopleChipsField';
import { EmailRowAvatar, PersonRowAvatar } from '@/components/PersonRow';
import { Button } from '@/components/ui/base-button';
import {
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import { InviteSeatNotice } from '@/components/workspace-plan/SeatBillingInfo';
import {
  type BrainMember,
  type BrainMemberAssignment,
  type BrainMembersAddAnswer,
  brainActionOptions,
  brainMembersAddition,
} from '@/lib/data/brain-actions';
import { isRaisedRole, shownRole } from '@/lib/data/raised-access';
import { workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainInvitationsReadOptions,
  workspaceInvitationsReadOptions,
  workspaceListReadOptions,
  workspacePickablePeopleReadOptions,
  workspaceSentInvitationsReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  closesActionDialog,
  INVITED_BRAIN_ROLES,
  type InvitedBrainRole,
  invitationCreation,
  WorkspaceActionError,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import { splitEmailList } from '@/lib/email-list';
import { announceInvitationsSent, type DeliveredInvitation } from '@/lib/invitation-email-toast';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { emailDomain, isInvitableEmail } from '@/lib/validate-email';
import { ViewerHasNoEffectNote } from '@/settings/kit/raised-access';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { departedFromWorkspace } from './departed-from-workspace';
import { useInvitationFailure } from './invitation-failure';

type DirectoryEntry = PublicApiOutputs['workspaces']['members']['list']['items'][number];
type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
type PendingInvitation = Extract<ListedInvitation, { readonly kind: 'workspace' }>;
type BrainInvitation = PublicApiOutputs['brains']['invitations']['list']['items'][number];

const ROLES: readonly BrainRole[] = ['viewer', 'editor', 'owner'];

type InviteRow =
  | {
      readonly kind: 'member';
      readonly key: string;
      readonly entry: DirectoryEntry;
      readonly role: BrainRole;
    }
  | {
      readonly kind: 'new';
      readonly key: string;
      readonly email: string;
      readonly role: InvitedBrainRole;
      readonly failure: string | null;
    }
  | { readonly kind: 'on-brain'; readonly key: string; readonly entry: DirectoryEntry }
  | { readonly kind: 'invalid'; readonly key: string; readonly text: string };

type Suggestion =
  | { readonly kind: 'member'; readonly entry: DirectoryEntry }
  | { readonly kind: 'email'; readonly email: string; readonly blocked: ReactNode };

type EmailStanding =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invitable' }
  | { readonly kind: 'blocked'; readonly reason: ReactNode };

function pendingEmails(invitations: readonly BrainInvitation[]): ReadonlySet<string> {
  return new Set(
    invitations.flatMap((invitation) =>
      invitation.kind === 'workspace' && invitation.status === 'pending'
        ? [invitation.email.toLowerCase()]
        : [],
    ),
  );
}

function directoryName(entry: DirectoryEntry): string {
  return entry.name || entry.email;
}

function suggestionKey(suggestion: Suggestion): string {
  return suggestion.kind === 'member' ? suggestion.entry.userId : `email:${suggestion.email}`;
}

function rowName(row: InviteRow): string {
  switch (row.kind) {
    case 'member':
    case 'on-brain':
      return directoryName(row.entry);
    case 'new':
      return row.email;
    case 'invalid':
      return row.text;
  }
}

export interface BrainInviteFormProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly workspaceName: string;
  readonly brainName: string;
  readonly restricted: boolean;
  readonly workspaceEdits: boolean;
  readonly accessReady: boolean;
  readonly accessRetry: ReactNode;
  readonly canAddOwner: boolean;
  readonly members: readonly BrainMember[];
  readonly failureMessage: (error: unknown, failed: ProseMessage) => ProseMessage | null;
  readonly lostBrain: (error: unknown) => boolean;
  readonly finished: () => void;
}

export function BrainInviteForm({
  host,
  scope,
  workspaceName,
  brainName,
  restricted,
  workspaceEdits,
  canAddOwner,
  accessReady,
  accessRetry,
  members,
  failureMessage,
  lostBrain,
  finished,
}: BrainInviteFormProps) {
  const { t, i18n } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const invitationFailure = useInvitationFailure();
  const inputRef = useRef<HTMLInputElement>(null);
  const roleNoteId = useId();
  const fieldId = useId();
  const workspaceScope = {
    layer: 'workspace',
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
  } as const;
  const directory = useQuery(workspacePickablePeopleReadOptions(async () => host, scope));
  const workspaces = useQuery(workspaceListReadOptions(host, scope));
  const workspace = workspaces.data?.items.find((entry) => entry.id === scope.workspaceId);
  const mayInvite =
    workspace !== undefined &&
    workspace.kind === 'team' &&
    workspaceSettingsAccess(workspace).allowsAction('workspaces.invitations.create');
  const managesMembers =
    workspace !== undefined &&
    can(readWorkspaceCapabilities(workspace.capabilities), 'manageMembers');
  const managedInvitations = useQuery({
    ...workspaceInvitationsReadOptions(host, workspaceScope),
    enabled: managesMembers,
  });
  const sentByYou = useQuery({
    ...workspaceSentInvitationsReadOptions(host, workspaceScope),
    enabled: mayInvite && !managesMembers,
  });
  const brainInvitations = useQuery(brainInvitationsReadOptions(host, scope));
  const invitationReads = managesMembers
    ? [brainInvitations, managedInvitations]
    : mayInvite
      ? [brainInvitations, sentByYou]
      : [];
  const invitationsKnown = invitationReads.every((read) => read.data !== undefined);
  const invitationsFailed = invitationReads.filter(
    (read) => read.data === undefined && read.isError,
  );
  const [refused, setRefused] = useState<ReadonlySet<string>>(() => new Set());
  const [rows, setRows] = useState<readonly InviteRow[]>([]);
  const [query, setQuery] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmingOwners, setConfirmingOwners] = useState(false);
  const firstRole: InvitedBrainRole = restricted ? 'viewer' : 'editor';
  const memberRoles = ROLES.filter((choice) => choice !== 'owner' || canAddOwner);
  const usable = (choice: BrainRole) => !isRaisedRole(choice, workspaceEdits);
  const startingMemberRole = memberRoles.filter(usable).includes(firstRole)
    ? firstRole
    : (memberRoles.find(usable) ?? firstRole);
  const startingInvitedRole: InvitedBrainRole = usable(firstRole) ? firstRole : 'editor';
  const addition = useMutation<
    BrainMembersAddAnswer | undefined,
    Error,
    readonly BrainMemberAssignment[]
  >({
    ...brainActionOptions(host, brainMembersAddition, scope),
    onError: (error) => void lostBrain(error),
  });
  const invitation = useMutation(workspaceActionOptions(host, invitationCreation, workspaceScope));

  const directoryLoaded = directory.data !== undefined;
  useEffect(() => {
    if (directoryLoaded) inputRef.current?.focus();
  }, [directoryLoaded]);

  const roleOf = new Map(members.map((member) => [member.userId, member.role]));
  const directoryPeople = (directory.data?.items ?? []).filter(
    (entry) => entry.userId !== scope.accountId,
  );
  const byEmail = new Map(directoryPeople.map((entry) => [entry.email.toLowerCase(), entry]));
  const hasRole = (entry: DirectoryEntry) => roleOf.has(entry.userId);
  const nobodyLeft = directoryPeople.every(hasRole);
  const ownEmail = directory.data?.items.find((entry) => entry.userId === scope.accountId)?.email;

  const pendingByEmail = new Map(
    [...(managedInvitations.data?.items ?? []), ...(sentByYou.data?.items ?? [])]
      .filter(
        (invitation): invitation is PendingInvitation =>
          invitation.kind === 'workspace' && invitation.status === 'pending',
      )
      .map((invitation) => [invitation.email.toLowerCase(), invitation]),
  );
  const invitedHere = pendingEmails(brainInvitations.data?.items ?? []);

  const standingOf = (email: string): EmailStanding => {
    if (workspace === undefined || ownEmail === undefined) return { kind: 'unknown' };
    if (!mayInvite)
      return {
        kind: 'blocked',
        reason: renderLocalizedMessage(
          msg({ message: 'Only Owners and Admins of {workspaceName} can invite new people.' }),
          { workspaceName: renderEntityName(workspaceName) },
        ),
      };
    if (!managesMembers && emailDomain(email) !== emailDomain(ownEmail)) {
      const domain = `@${emailDomain(ownEmail)}`;
      return {
        kind: 'blocked',
        reason: t`You can invite only people with an ${domain} email address.`,
      };
    }
    const key = email.toLowerCase();
    const pending = pendingByEmail.get(key);
    if (
      invitedHere.has(key) ||
      pending?.brains.some((brain) => brain.brainId === scope.brainId) === true
    )
      return {
        kind: 'blocked',
        reason: renderLocalizedMessage(msg({ message: 'Already invited to {brainName}.' }), {
          brainName: renderEntityName(brainName),
        }),
      };
    if (pending !== undefined)
      return {
        kind: 'blocked',
        reason: renderLocalizedMessage(
          msg({
            message:
              'Already invited to {workspaceName}. You can add them to {brainName} once they join.',
          }),
          {
            workspaceName: renderEntityName(workspaceName),
            brainName: renderEntityName(brainName),
          },
        ),
      };
    if (refused.has(key))
      return {
        kind: 'blocked',
        reason: renderLocalizedMessage(msg({ message: 'Already invited to {workspaceName}.' }), {
          workspaceName: renderEntityName(workspaceName),
        }),
      };
    return invitationsKnown ? { kind: 'invitable' } : { kind: 'unknown' };
  };
  const classify = (text: string): InviteRow | null => {
    const trimmed = text.trim();
    const key = trimmed.toLowerCase();
    if (key === '') return null;
    const entry = byEmail.get(key);
    if (entry !== undefined)
      return hasRole(entry)
        ? { kind: 'on-brain', key: entry.userId, entry }
        : { kind: 'member', key: entry.userId, entry, role: startingMemberRole };
    if (!isInvitableEmail(trimmed)) return { kind: 'invalid', key, text: trimmed };
    return { kind: 'new', key, email: trimmed, role: startingInvitedRole, failure: null };
  };

  const addRows = (added: readonly InviteRow[]) => {
    addition.reset();
    setRows((current) => {
      const known = new Set(current.map((row) => row.key));
      const next = [...current];
      for (const row of added) {
        if (known.has(row.key)) continue;
        known.add(row.key);
        next.push(row);
      }
      return next;
    });
  };

  const commitTyped = (text: string): boolean => {
    const added = splitEmailList(text).flatMap((entry) => classify(entry) ?? []);
    if (added.length === 0) return false;
    addRows(added);
    setQuery('');
    setListOpen(false);
    return true;
  };

  const sendableRow = (row: InviteRow): boolean =>
    row.kind === 'member' || (row.kind === 'new' && standingOf(row.email).kind === 'invitable');

  const chosenKeys = new Set(rows.map((row) => row.key));
  const typedRow = (text: string): InviteRow | null => {
    const typed = isInvitableEmail(text.trim()) ? classify(text) : null;
    return typed === null || chosenKeys.has(typed.key) ? null : typed;
  };
  const keepsTyped = (text: string): boolean => {
    const typed = typedRow(text);
    return typed !== null && sendableRow(typed);
  };

  const needle = query.trim().toLowerCase();
  const people = directoryPeople
    .filter(
      (entry) =>
        !chosenKeys.has(entry.userId) &&
        (entry.name.toLowerCase().includes(needle) || entry.email.toLowerCase().includes(needle)),
    )
    .toSorted(
      (a, b) =>
        Number(hasRole(a)) - Number(hasRole(b)) || directoryName(a).localeCompare(directoryName(b)),
    )
    .map((entry): Suggestion => ({ kind: 'member', entry }));
  const typedEmail =
    isInvitableEmail(query.trim()) && !byEmail.has(needle) && !chosenKeys.has(needle)
      ? query.trim()
      : null;
  const typedStanding = typedEmail === null ? null : standingOf(typedEmail);
  const groups: InviteSearchGroup<Suggestion>[] = [
    ...(typedEmail === null || typedStanding === null || typedStanding.kind === 'unknown'
      ? []
      : [
          {
            value: 'email',
            label: null,
            items: [
              {
                kind: 'email' as const,
                email: typedEmail,
                blocked: typedStanding.kind === 'blocked' ? typedStanding.reason : null,
              },
            ],
          },
        ]),
    ...(people.length === 0
      ? []
      : [{ value: 'people', label: t`People in ${workspaceName}`, items: people }]),
  ];

  const pick = (suggestion: Suggestion) => {
    if (suggestion.kind === 'member') {
      const { entry } = suggestion;
      if (hasRole(entry)) return;
      addRows([{ kind: 'member', key: entry.userId, entry, role: startingMemberRole }]);
    } else {
      if (suggestion.blocked !== null) return;
      addRows([
        {
          kind: 'new',
          key: suggestion.email.toLowerCase(),
          email: suggestion.email,
          role: startingInvitedRole,
          failure: null,
        },
      ]);
    }
    setQuery('');
    setListOpen(false);
  };

  const draft = typedRow(query);
  const listed = draft === null ? rows : [...rows, draft];
  const memberRows = listed.flatMap((row) => (row.kind === 'member' ? [row] : []));
  const newRows = listed.flatMap((row) => (row.kind === 'new' && sendableRow(row) ? [row] : []));
  const sendable = memberRows.length + newRows.length;
  const owners = memberRows.filter((row) => row.role === 'owner');
  const ownerNames = owners.map((row) => directoryName(row.entry));
  const name = renderEntityNameList(ownerNames, i18n.locale);
  const assignments = memberRows.map((row) => ({ userId: row.entry.userId, role: row.role }));

  const additionFailure = (error: unknown): ProseMessage | null => {
    const departedIds = departedFromWorkspace(error, 'brains.members.add');
    const departed = memberRows.filter((row) => departedIds.has(row.entry.userId));
    if (departed.length > 0) {
      const departedNames = departed.map((row) => directoryName(row.entry));
      return departed.length === 1
        ? namedMessage(
            msg({
              message:
                '{departedNames} is no longer in {workspaceName}. Remove them and try again.',
            }),
            { departedNames, workspaceName },
          )
        : namedMessage(
            msg({
              message:
                '{departedNames} are no longer in {workspaceName}. Remove them and try again.',
            }),
            { departedNames, workspaceName },
          );
    }
    return failureMessage(
      error,
      owners.length > 0
        ? owners.length === 1
          ? namedMessage(
              msg({ message: "Couldn't make {name} an Owner of {brainName}. Try again." }),
              { name: ownerNames, brainName },
            )
          : namedMessage(
              msg({ message: "Couldn't make {names} Owners of {brainName}. Try again." }),
              { names: ownerNames, brainName },
            )
        : t`Couldn't invite people. Try again.`,
    );
  };
  const failure = addition.isError ? additionFailure(addition.error) : null;

  const send = async () => {
    if (!accessReady || sending) return;
    setSending(true);
    const added = memberRows;
    if (added.length > 0) {
      try {
        await addition.mutateAsync(assignments);
      } catch {
        setSending(false);
        return;
      }
    }
    setConfirmingOwners(false);
    const delivered: DeliveredInvitation[] = [];
    const failures = new Map<string, string>();
    const alreadyInvited: string[] = [];
    const addedNames = added.map((entry) => directoryName(entry.entry));
    const announceAll = () => {
      if (
        added.length > 0 &&
        newRows.length === 0 &&
        added.every((entry) => entry.role === 'owner')
      )
        toast.show({
          title:
            added.length === 1
              ? renderLocalizedMessage(msg({ message: '{name} is now an Owner of {brainName}' }), {
                  name,
                  brainName: renderEntityName(brainName),
                })
              : renderLocalizedMessage(msg({ message: '{names} are now Owners of {brainName}' }), {
                  names: renderEntityNameList(addedNames, i18n.locale),
                  brainName: renderEntityName(brainName),
                }),
          tone: 'success',
        });
      else announceAdded(addedNames);
      announceInvitationsSent(delivered);
    };
    for (const row of newRows) {
      try {
        const delivery = await invitation.mutateAsync({
          email: row.email,
          role: 'member',
          brains: [{ brainId: scope.brainId, role: row.role }],
        });
        delivered.push({ email: row.email, delivery });
      } catch (error) {
        if (closesActionDialog(error)) {
          const message = invitationFailure(error, invitationCreation.action, row.email);
          if (message !== null) toast.show({ title: message, tone: 'error' });
          announceAll();
          finished();
          return;
        }
        if (error instanceof WorkspaceActionError && error.failure.kind === 'already-invited') {
          alreadyInvited.push(row.key);
          continue;
        }
        const message = invitationFailure(error, invitationCreation.action, row.email);
        if (message !== null) failures.set(row.key, message);
      }
    }
    setSending(false);
    if (alreadyInvited.length > 0)
      setRefused((current) => new Set([...current, ...alreadyInvited]));
    announceAll();
    if (failures.size === 0 && delivered.length === newRows.length) {
      finished();
      return;
    }
    const done = new Set([
      ...added.map((row) => row.key),
      ...delivered.map((entry) => entry.email.toLowerCase()),
    ]);
    setRows((current) =>
      current
        .filter((row) => !done.has(row.key))
        .map((row) =>
          row.kind === 'new' ? { ...row, failure: failures.get(row.key) ?? null } : row,
        ),
    );
  };

  const announceAdded = (names: readonly string[]) => {
    const [only] = names;
    if (names.length === 0) return;
    if (names.length === 1 && only !== undefined) {
      const name = only;
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Invited {name}' }), {
          name: renderEntityName(name),
        }),
        tone: 'success',
      });
      return;
    }
    toast.show({
      title: t`${plural(names.length, { one: 'Invited # person', other: 'Invited # people' })}`,
      tone: 'success',
    });
  };

  const submit = () => {
    if (!accessReady || sendable === 0 || sending) return;
    addition.reset();
    if (listed !== rows) {
      setRows(listed);
      setQuery('');
      setListOpen(false);
    }
    if (owners.length > 0) setConfirmingOwners(true);
    else void send();
  };

  function roleSelect<R extends BrainRole>(
    name: string,
    value: R,
    choices: readonly R[],
    change: (next: R) => void,
  ) {
    const choosable = choices.filter(usable);
    if (choosable.length <= 1)
      return <span className="px-2 text-1sm text-muted-foreground">{roleLabel(value)}</span>;
    return (
      <Select<R>
        value={value}
        onValueChange={(next) => {
          if (next !== null) change(next);
        }}
        disabled={sending}
      >
        <SelectTrigger
          aria-label={t`Role for ${name}`}
          aria-describedby={workspaceEdits ? roleNoteId : undefined}
          className="w-28"
        >
          <SelectValue>{roleLabel(value)}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end">
          {choices.map((choice) => (
            <SelectItem key={choice} value={choice} disabled={!usable(choice)}>
              {roleLabel(choice)}
            </SelectItem>
          ))}
          {workspaceEdits ? (
            <ViewerHasNoEffectNote
              workspaceName={workspaceName}
              marked={false}
              className="max-w-64 border-t px-2 pt-2 pb-1.5"
            />
          ) : null}
        </SelectContent>
      </Select>
    );
  }

  const replaceRow = (next: InviteRow) =>
    setRows((current) => current.map((row) => (row.key === next.key ? next : row)));
  const removeRow = (key: string) => {
    addition.reset();
    setRows((current) => current.filter((row) => row.key !== key));
  };

  const topNote =
    nobodyLeft && needle === ''
      ? mayInvite
        ? renderLocalizedMessage(
            msg({
              message:
                'Everyone in {workspaceName} is already in {brainName}. Type an email to invite someone new.',
            }),
            {
              workspaceName: renderEntityName(workspaceName),
              brainName: renderEntityName(brainName),
            },
          )
        : renderLocalizedMessage(
            msg({ message: 'Everyone in {workspaceName} is already in {brainName}.' }),
            {
              workspaceName: renderEntityName(workspaceName),
              brainName: renderEntityName(brainName),
            },
          )
      : null;
  const footer =
    needle === ''
      ? !nobodyLeft && mayInvite
        ? renderLocalizedMessage(
            msg({ message: 'Not in {workspaceName}? Type their email to invite them.' }),
            { workspaceName: renderEntityName(workspaceName) },
          )
        : null
      : nobodyLeft
        ? renderLocalizedMessage(
            msg({ message: 'Everyone in {workspaceName} is already in {brainName}.' }),
            {
              workspaceName: renderEntityName(workspaceName),
              brainName: renderEntityName(brainName),
            },
          )
        : null;

  return (
    <DialogContent
      closeDisabled={sending}
      initialFocus={inputRef}
      // oxlint-disable-next-line shadcn/no-restyle -- The Owner confirmation opens over this dialog, whose edges would otherwise show around it. DialogContent has no variant for a nested dialog yet.
      className="data-nested-dialog-open:opacity-0 sm:max-w-xl"
    >
      <DialogHeader>
        <DialogTitle multiline>
          {renderLocalizedMessage(msg({ message: 'Invite people to {brainName}' }), {
            brainName: renderEntityName(brainName),
          })}
        </DialogTitle>
        {workspace !== undefined && newRows.length > 0 ? (
          <InviteSeatNotice workspace={workspace} who="new-people" />
        ) : null}
      </DialogHeader>
      <ConfirmationStatus pending={sending} label={t`Inviting`} />
      {workspaceEdits ? (
        <ViewerHasNoEffectNote
          id={roleNoteId}
          workspaceName={workspaceName}
          marked={false}
          className="sr-only"
        />
      ) : null}
      <form
        className="flex min-h-0 flex-col gap-4"
        aria-busy={sending}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {directory.data === undefined ? (
          directory.isError ? (
            <p role="alert" className="text-sm text-destructive">
              <Trans>Couldn't load the people in this workspace.</Trans>
            </p>
          ) : (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" className="size-4" />
              <Trans>Loading</Trans>
            </p>
          )
        ) : (
          <div className="flex flex-col gap-2">
            <span className="flex items-baseline justify-between gap-4">
              <label htmlFor={fieldId} className="text-sm font-medium">
                <Trans>Add people by name or email</Trans>
              </label>
              {listed.length > 0 ? (
                <span className="text-1sm text-muted-foreground">
                  <Plural value={listed.length} one="# person" other="# people" />
                </span>
              ) : null}
            </span>
            <InviteSearchField<Suggestion>
              id={fieldId}
              inputRef={inputRef}
              placeholder={t`Name or email`}
              groups={groups}
              query={query}
              onQueryChange={setQuery}
              open={listOpen}
              onOpenChange={setListOpen}
              pick={pick}
              commitTyped={commitTyped}
              keepsTyped={keepsTyped}
              submit={submit}
              keyOf={suggestionKey}
              labelOf={(item) => (item.kind === 'member' ? directoryName(item.entry) : item.email)}
              disabledOf={(item) =>
                item.kind === 'member' ? hasRole(item.entry) : item.blocked !== null
              }
              renderItem={(suggestion) => (
                <SuggestionOption
                  suggestion={suggestion}
                  workspaceName={workspaceName}
                  existing={
                    suggestion.kind === 'member' ? roleOf.get(suggestion.entry.userId) : undefined
                  }
                  existingLabel={(role) =>
                    roleLabel(shownRole(role, workspaceEdits)) ?? t`Already in ${brainName}`
                  }
                />
              )}
              topNote={topNote}
              footer={footer}
              empty={
                needle === ''
                  ? null
                  : renderLocalizedMessage(msg({ message: 'No one in {workspaceName} matches.' }), {
                      workspaceName: renderEntityName(workspaceName),
                    })
              }
              disabled={sending}
            />
          </div>
        )}
        <InviteeList label={t`People to invite`} afterLastRemoved={inputRef}>
          {rows.map((row) => (
            <InviteRowView
              key={row.key}
              row={row}
              standing={row.kind === 'new' ? standingOf(row.email) : null}
              workspaceName={workspaceName}
              brainName={brainName}
              disabled={sending}
              remove={() => removeRow(row.key)}
              roleControl={
                row.kind === 'member'
                  ? roleSelect(directoryName(row.entry), row.role, memberRoles, (role) =>
                      replaceRow({ ...row, role }),
                    )
                  : row.kind === 'new'
                    ? roleSelect(row.email, row.role, INVITED_BRAIN_ROLES, (role) =>
                        replaceRow({ ...row, role, failure: null }),
                      )
                    : null
              }
            />
          ))}
        </InviteeList>
        {invitationsFailed.length > 0 ? (
          <div role="alert" className="flex items-center gap-3 text-sm text-muted-foreground">
            <Trans>Couldn't check who's already invited.</Trans>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                for (const read of invitationsFailed) void read.refetch();
              }}
            >
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : null}
        {confirmingOwners ? null : accessRetry}
        {confirmingOwners ? null : <ConfirmationFailure failure={failure} />}
        <DialogFooter className="mt-2">
          <ConfirmationCancel pending={sending}>
            <Trans>Cancel</Trans>
          </ConfirmationCancel>
          <ConfirmationAction
            type="submit"
            pending={sending}
            label={
              sendable === 0
                ? t`Invite`
                : t`${plural(sendable, { one: 'Invite # person', other: 'Invite # people' })}`
            }
            pendingLabel={t`Inviting`}
            variant="default"
            available={accessReady && sendable > 0}
          />
        </DialogFooter>
      </form>
      <Confirmation
        open={confirmingOwners}
        pending={sending}
        onOpenChange={(next) => {
          setConfirmingOwners(next);
          if (!next) addition.reset();
        }}
      >
        {confirmingOwners ? (
          <ConfirmationDialogContent
            title={
              owners.length === 1
                ? renderLocalizedMessage(msg({ message: 'Make {name} an Owner of {brainName}?' }), {
                    name,
                    brainName: renderEntityName(brainName),
                  })
                : renderLocalizedMessage(msg({ message: 'Make {names} Owners of {brainName}?' }), {
                    names: name,
                    brainName: renderEntityName(brainName),
                  })
            }
            description={
              owners.length === 1 ? (
                <>
                  <Trans>
                    As an Owner, {name} can manage the brain's Owners, change who can open it and
                    delete it. You stay an Owner.
                  </Trans>
                  {restricted ? (
                    <>
                      {' '}
                      <span>
                        <Trans>{name} will also be able to open it.</Trans>
                      </span>
                    </>
                  ) : null}
                </>
              ) : (
                <>
                  <Trans>
                    As Owners, they can manage the brain's Owners, change who can open it and delete
                    it. You stay an Owner.
                  </Trans>
                  {restricted ? (
                    <>
                      {' '}
                      <span>
                        <Trans>They'll also be able to open it.</Trans>
                      </span>
                    </>
                  ) : null}
                </>
              )
            }
            action={owners.length === 1 ? t`Make Owner` : t`Make Owners`}
            pendingAction={owners.length === 1 ? t`Making Owner` : t`Making Owners`}
            destructive={false}
            pending={sending}
            failure={failure}
            available={accessReady}
            onConfirm={() => void send()}
          >
            {accessRetry}
          </ConfirmationDialogContent>
        ) : null}
      </Confirmation>
    </DialogContent>
  );
}

function SuggestionOption({
  suggestion,
  workspaceName,
  existing,
  existingLabel,
}: {
  readonly suggestion: Suggestion;
  readonly workspaceName: string;
  readonly existing: OpenEnum<BrainRole> | undefined;
  readonly existingLabel: (role: OpenEnum<BrainRole>) => string;
}) {
  if (suggestion.kind === 'member') {
    const { entry } = suggestion;
    return (
      <PeopleOption
        avatar={
          <PersonRowAvatar seed={entry.email} name={directoryName(entry)} image={entry.image} />
        }
        name={directoryName(entry)}
        detail={entry.email}
        status={existing === undefined ? null : existingLabel(existing)}
      />
    );
  }
  return (
    <>
      <span aria-hidden="true" className="flex shrink-0">
        <EmailRowAvatar />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate" translate="no" dir="auto">
          {suggestion.email}
        </span>
        <span className="text-1sm text-muted-foreground">
          {suggestion.blocked ??
            renderLocalizedMessage(msg({ message: 'New to {workspaceName} · joins as a Member' }), {
              workspaceName: renderEntityName(workspaceName),
            })}
        </span>
      </span>
    </>
  );
}

function InviteRowView({
  row,
  standing,
  workspaceName,
  brainName,
  disabled,
  remove,
  roleControl,
}: {
  readonly row: InviteRow;
  readonly standing: EmailStanding | null;
  readonly workspaceName: string;
  readonly brainName: string;
  readonly disabled: boolean;
  readonly remove: () => void;
  readonly roleControl: ReactNode;
}) {
  const { t } = useLingui();
  const name = rowName(row);
  switch (row.kind) {
    case 'member':
      return (
        <InviteeRow
          avatar={<PersonRowAvatar seed={row.entry.email} name={name} image={row.entry.image} />}
          title={name}
          detail={
            hasDistinctPersonDetail(name, row.entry.email) ? (
              <span translate="no" dir="auto">
                {row.entry.email}
              </span>
            ) : null
          }
          control={roleControl}
          removeLabel={name}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'on-brain':
      return (
        <InviteeRow
          avatar={<PersonRowAvatar seed={row.entry.email} name={name} image={row.entry.image} />}
          title={name}
          detail={
            hasDistinctPersonDetail(name, row.entry.email) ? (
              <span translate="no" dir="auto">
                {row.entry.email}
              </span>
            ) : null
          }
          control={
            <span className="text-1sm text-muted-foreground">{t`Already in ${brainName}`}</span>
          }
          removeLabel={name}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'new':
      if (standing?.kind === 'blocked')
        return (
          <InviteeRow
            avatar={<InviteeProblemAvatar />}
            title={row.email}
            detail={standing.reason}
            problem
            control={null}
            removeLabel={name}
            remove={remove}
            disabled={disabled}
          />
        );
      return (
        <InviteeRow
          avatar={<PersonRowAvatar seed={row.email} name={row.email} image={null} />}
          title={row.email}
          detail={
            row.failure !== null ? (
              <span role="alert">{row.failure}</span>
            ) : standing?.kind === 'invitable' ? (
              renderLocalizedMessage(msg({ message: 'Joins {workspaceName} as a Member' }), {
                workspaceName: renderEntityName(workspaceName),
              })
            ) : null
          }
          problem={row.failure !== null}
          control={standing?.kind === 'invitable' ? roleControl : null}
          removeLabel={name}
          remove={remove}
          disabled={disabled}
        />
      );
    case 'invalid':
      return (
        <InviteeRow
          avatar={<InviteeProblemAvatar />}
          title={row.text}
          detail={t`Not a valid email address`}
          problem
          control={null}
          removeLabel={name}
          remove={remove}
          disabled={disabled}
        />
      );
  }
}
