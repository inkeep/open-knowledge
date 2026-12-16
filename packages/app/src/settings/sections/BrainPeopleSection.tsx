import {
  assignableRolesOf,
  type BrainAudience,
  blockedOnlyBy,
  can,
  type OpenEnum,
  type PublicApiOutputs,
  REASON,
  readMemberCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import {
  type BrainRole,
  knownBrainAudience,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { BrainLeaveRefusalSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { Building2Icon, ChevronDownIcon, LockIcon, MoreHorizontalIcon } from 'lucide-react';
import { type ReactElement, type ReactNode, type RefObject, useId, useRef, useState } from 'react';
import { Confirmation, ConfirmationDialogContent } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { PersonRowAvatar } from '@/components/PersonRow';
import { AlertDialogBody } from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  BrainActionError,
  type BrainMember,
  type BrainRoleChange,
  brainActionKey,
  brainActionOptions,
  brainActionOutcomeUnknown,
  brainAudienceChange,
  brainLeave,
  brainMakePrivateOptions,
  brainMemberRemoval,
  brainMemberRoleChange,
  brainMembersAddition,
  brainOwnerAssignment,
  isOutdatedBrainAction,
  pendingBrainAction,
} from '@/lib/data/brain-actions';
import { NO_FAILURE_KEPT, usePendingActionInputs } from '@/lib/data/pending-action-inputs';
import { everyoneInWorkspaceEdits, isRaisedRole, shownRole } from '@/lib/data/raised-access';
import {
  type BrainSettingsAccess,
  brainSettingsAccess,
  offersBrainInvitations,
  offersBrainSharedFiles,
} from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainAudienceReadOptions,
  brainMembersReadOptions,
  brainReadOptions,
  workspacePickablePeopleReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { invitationCreation, workspaceActionKey } from '@/lib/data/workspace-actions';
import { messageContent, namedMessage, type ProseMessage } from '@/lib/named-message';
import { REASON_COPY } from '@/lib/reason-copy';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ViewerHasNoEffectNote } from '@/settings/kit/raised-access';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
  SettingsViewOnlyRow,
} from '@/settings/kit/settings-action-row';
import { SettingsMemberRole } from '@/settings/kit/settings-member-role';
import {
  SettingsMembersTable,
  SettingsMembersTableActionsHead,
  SettingsMembersTableNameHead,
  SettingsMembersTablePerson,
  SettingsMembersTableRoleHead,
  selfFirstThenName,
} from '@/settings/kit/settings-members-table';
import { SettingsPersonCell } from '@/settings/kit/settings-person-cell';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsTableHeader } from '@/settings/kit/settings-table';
import { SettingsViewOnlySwitch } from '@/settings/kit/settings-view-only-focus';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import {
  SettingsSearchBlock,
  SettingsSearchFailure,
  SettingsSearchRow,
  useSettingsSearchFailed,
} from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { BrainInviteForm } from './BrainInviteDialog';
import { BrainInvitedSection } from './BrainInvitedSection';
import { BrainPeoplePlaceholder } from './BrainSectionPlaceholders';
import { BrainSharedFilesSection } from './BrainSharedFilesSection';
import { departedFromWorkspace } from './departed-from-workspace';
import { unreadableBrainAccess } from './unreadable-brain-access';

type BrainScope = SettingsLayerScope<'project'>;
type AudienceRead = PublicApiOutputs['brains']['audience']['get'];
type DirectoryEntry = PublicApiOutputs['workspaces']['members']['list']['items'][number]['user'];
type KnownAccess = Extract<BrainSettingsAccess, { readonly status: 'known' }>;
interface KeptPerson {
  readonly role: BrainRole;
  readonly name: string;
}
interface MemberList {
  readonly items: readonly BrainMember[];
}

const ROLES: readonly BrainRole[] = ['viewer', 'editor', 'owner'];

function withRoleChanges(members: MemberList, changes: readonly BrainRoleChange[]): MemberList {
  if (changes.length === 0) return members;
  return {
    ...members,
    items: members.items.map((member) => {
      const change = changes.findLast(
        (candidate) =>
          candidate.userId === member.user.userId && candidate.roleVersion === member.roleVersion,
      );
      return change === undefined ? member : { ...member, role: change.role };
    }),
  };
}

export interface BrainPeopleSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspaceName: string;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly lostAccess: () => void;
  readonly fileLink: (hash: string) => ReactElement;
}

interface PeopleContext {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspaceName: string;
  readonly brainName: string;
  readonly audience: BrainAudience;
  readonly teamCanEdit: boolean;
  readonly workspaceEdits: boolean;
  readonly refreshing: boolean;
  readonly readProblem: boolean;
  readonly accessReady: boolean;
  readonly retry: () => void;
  readonly access: KnownAccess;
  readonly lostAccess: () => void;
}

export function BrainPeopleSection({
  host,
  scope,
  workspaceName,
  unavailable,
  lostAccess,
  fileLink,
}: BrainPeopleSectionProps) {
  const brain = useQuery(brainReadOptions(host, scope));
  const audience = useQuery(brainAudienceReadOptions(host, scope));
  const membersRead = brainMembersReadOptions(async () => host, scope);
  const members = useQuery(membersRead);
  const roleChanges = usePendingActionInputs(
    pendingBrainAction(brainMemberRoleChange, scope, membersRead.queryKey, NO_FAILURE_KEPT),
  );
  const peopleHeading = useRef<HTMLHeadingElement>(null);
  const access = brainSettingsAccess(brain.data);
  const reads = [brain, audience, members] as const;
  const failedReads = reads.filter((read) => read.isError);
  const retry = () => {
    for (const read of reads) void read.refetch({ cancelRefetch: false });
  };
  if (
    (brain.data !== undefined && brain.data.workspaceId !== scope.workspaceId) ||
    (audience.data !== undefined && audience.data.workspaceId !== scope.workspaceId)
  ) {
    return (
      <p role="alert" className="text-sm">
        <SettingsSearchFailure />
        <Trans>This brain moved to another workspace. Open it from the brain list.</Trans>
      </p>
    );
  }
  if (failedReads.some((read) => read.data === undefined)) return unavailable({ retry });
  if (
    brain.data === undefined ||
    audience.data === undefined ||
    members.data === undefined ||
    access.status === 'pending'
  )
    return <BrainPeoplePlaceholder />;
  const brainAudience = knownBrainAudience(audience.data.audience);
  if (brainAudience === undefined) return <UnreadableAudience />;
  const teamCanEdit = everyoneInWorkspaceEdits('team', brain.data.capabilities);
  const refreshing = reads.some((read) => read.fetchStatus !== 'idle');
  const readProblem = failedReads.length > 0 || brain.data.audience !== brainAudience;
  const people: PeopleContext = {
    host,
    scope,
    workspaceName,
    brainName: brain.data.name,
    audience: brainAudience,
    teamCanEdit,
    workspaceEdits: brainAudience === 'team' && teamCanEdit,
    refreshing,
    readProblem,
    accessReady: !refreshing && !readProblem,
    retry,
    access,
    lostAccess,
  };
  return (
    <>
      <GeneralAccess people={people} audienceRead={audience.data} />
      <PeopleWithAccess
        people={people}
        members={withRoleChanges(members.data, roleChanges)}
        heading={peopleHeading}
      />
      {offersBrainInvitations(access) ? (
        <BrainInvitedSection
          host={host}
          scope={scope}
          workspaceName={workspaceName}
          brainName={brain.data.name}
          afterLastCancel={peopleHeading}
        />
      ) : null}
      {offersBrainSharedFiles(access) ? (
        <BrainSharedFilesSection
          host={host}
          scope={scope}
          workspace={{ kind: 'team', name: workspaceName }}
          fileLink={fileLink}
        />
      ) : null}
    </>
  );
}

function UnreadableAudience() {
  const { t } = useLingui();
  useSettingsSearchFailed();
  return (
    <p role="alert" className="text-sm">
      {t(unreadableBrainAccess())}
    </p>
  );
}

function useActionFailure() {
  const { t } = useLingui();
  return (error: unknown, failed: ProseMessage): ProseMessage | null => {
    if (!(error instanceof BrainActionError)) return failed;
    const { failure } = error;
    switch (failure.kind) {
      case 'superseded':
        return null;
      case 'refused':
        return t`You can't change who has access to this brain.`;
      case 'hidden':
        return t`This brain is no longer available.`;
      case 'declined':
        switch (BrainLeaveRefusalSchema.safeParse(failure.refusal).data?.reason) {
          case 'last_owner':
            return t(REASON_COPY.last_owner());
          case REASON.brain_access_blocked:
            return t`Access to this brain can't change until we fix a problem with it.`;
          default:
            return failed;
        }
      case 'outdated':
      case 'misaddressed':
        return t`Who has access changed. Check the list and try again.`;
      case 'unanswered':
      case 'unconfirmed':
        return t`It isn't clear whether the change was saved. Check the list before trying again.`;
      case 'busy':
      case 'failed':
        return failed;
    }
  };
}

function isHiddenFailure(error: unknown): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'hidden';
}

function useLostBrain(people: PeopleContext) {
  const { t } = useLingui();
  return (error: unknown): boolean => {
    if (!isHiddenFailure(error)) return false;
    toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
    people.lostAccess();
    return true;
  };
}

function GeneralAccess({
  people,
  audienceRead,
}: {
  readonly people: PeopleContext;
  readonly audienceRead: AudienceRead;
}) {
  const { t } = useLingui();
  const [asking, setAsking] = useState<BrainAudience | null>(null);
  const changing =
    useIsMutating({ mutationKey: brainActionKey(brainAudienceChange, people.scope) }) > 0;
  const { workspaceName, audience, teamCanEdit } = people;
  const choices = {
    team: {
      value: 'team',
      label: t`Everyone in ${workspaceName}`,
      description: teamCanEdit
        ? t`Everyone in ${workspaceName} can open and edit`
        : t`Everyone in ${workspaceName} can open`,
      icon: Building2Icon,
    },
    restricted: {
      value: 'restricted',
      label: t`Only people added`,
      description: t`Only people added can open`,
      icon: LockIcon,
    },
  } as const;
  const items = Object.values(choices);
  const shown = choices[audience];
  const canChange = people.access.allowsAction('brains.audience.update');
  const descriptionId = useId();
  return (
    <SettingsSectionLayout entry="brainPeople.generalAccessSection" hideTitle>
      <SettingsActionGroup>
        <SettingsSearchRow entry="brainPeople.generalAccess">
          <SettingsViewOnlySwitch
            viewOnly={!canChange}
            view={
              <SettingsViewOnlyRow
                entry="brainPeople.generalAccess"
                description={shown.description}
                value={shown.label}
              />
            }
            editable={
              <SettingsActionRow
                entry="brainPeople.generalAccess"
                action={
                  <Select<BrainAudience>
                    disabled={!people.accessReady}
                    items={items}
                    value={audience}
                    onValueChange={(next) => {
                      if (next !== null && next !== audience) setAsking(next);
                    }}
                  >
                    <SelectTrigger
                      aria-label={t`Workspace access`}
                      aria-describedby={descriptionId}
                      className="w-fit max-w-full min-w-48"
                    >
                      <SelectValue>
                        <span className="flex min-w-0 items-center gap-2">
                          <shown.icon aria-hidden="true" className="text-muted-foreground" />
                          <span className="truncate">{shown.label}</span>
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent align="end">
                      {items.map((choice) => (
                        <SelectItem key={choice.value} value={choice.value}>
                          <span className="flex items-start gap-2">
                            <choice.icon
                              aria-hidden="true"
                              className="mt-0.5 text-muted-foreground"
                            />
                            <span className="flex flex-col">
                              <span>{choice.label}</span>
                              <span className="text-1sm text-muted-foreground">
                                {choice.description}
                              </span>
                            </span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                }
              >
                <SettingsRowLabel
                  description={<span id={descriptionId}>{shown.description}</span>}
                />
              </SettingsActionRow>
            }
          />
        </SettingsSearchRow>
      </SettingsActionGroup>
      <Confirmation
        open={asking === 'team'}
        pending={changing}
        onOpenChange={(next) => {
          if (!next) setAsking(null);
        }}
      >
        {asking === 'team' ? (
          <OpenToEveryoneDialog
            people={people}
            audienceRead={audienceRead}
            closed={() => setAsking(null)}
          />
        ) : null}
      </Confirmation>
      <Confirmation
        open={asking === 'restricted'}
        pending={changing}
        onOpenChange={(next) => {
          if (!next) setAsking(null);
        }}
      >
        {asking === 'restricted' ? (
          <MakePrivateDialog
            people={people}
            audienceRead={audienceRead}
            closed={() => setAsking(null)}
          />
        ) : null}
      </Confirmation>
    </SettingsSectionLayout>
  );
}

function useAudienceChanged(people: PeopleContext, closed: () => void) {
  const lostBrain = useLostBrain(people);
  return {
    onSuccess: (message: ReactNode) => {
      toast.show({ title: message, tone: 'success' });
      closed();
    },
    onError: (error: unknown) => void lostBrain(error),
  };
}

function AccessReadRetry({
  people,
  heading,
  directory,
}: {
  readonly people: PeopleContext;
  readonly heading?: RefObject<HTMLHeadingElement | null>;
  readonly directory?: {
    readonly failed: boolean;
    readonly refreshing: boolean;
    readonly retry: () => void;
  };
}) {
  if (!people.readProblem && !directory?.failed) return null;
  return (
    <div role="alert" className="flex items-center justify-between gap-3 text-sm">
      <p className="text-destructive">
        {directory?.failed ? (
          <Trans>Couldn't load the people in this workspace.</Trans>
        ) : (
          <Trans>Couldn't load people.</Trans>
        )}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={people.refreshing || directory?.refreshing}
        onClick={(event) => {
          const target =
            heading?.current ??
            event.currentTarget.closest<HTMLElement>('[role="alertdialog"], [role="dialog"]');
          target?.focus();
          people.retry();
          directory?.retry();
        }}
      >
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

function OpenToEveryoneDialog({
  people,
  audienceRead,
  closed,
}: {
  readonly people: PeopleContext;
  readonly audienceRead: AudienceRead;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useActionFailure();
  const changed = useAudienceChanged(people, closed);
  const { workspaceName, brainName, teamCanEdit } = people;
  const change = useMutation({
    ...brainActionOptions(people.host, brainAudienceChange, people.scope),
    onSuccess: () =>
      changed.onSuccess(
        teamCanEdit
          ? renderLocalizedMessage(
              msg({ message: 'Everyone in {workspaceName} can edit {brainName}' }),
              {
                workspaceName: renderEntityName(workspaceName),
                brainName: renderEntityName(brainName),
              },
            )
          : renderLocalizedMessage(
              msg({ message: 'Everyone in {workspaceName} can open {brainName}' }),
              {
                workspaceName: renderEntityName(workspaceName),
                brainName: renderEntityName(brainName),
              },
            ),
      ),
    onError: changed.onError,
  });
  const failure = change.isError
    ? failureMessage(change.error, t`Couldn't change who has access. Try again.`)
    : null;
  return (
    <ConfirmationDialogContent
      title={renderLocalizedMessage(
        msg({ message: 'Open {brainName} to everyone in {workspaceName}?' }),
        {
          brainName: renderEntityName(brainName),
          workspaceName: renderEntityName(workspaceName),
        },
      )}
      description={
        <>
          <span className="block">
            {teamCanEdit ? (
              <Trans>Everyone in {renderEntityName(workspaceName)} can open and edit it.</Trans>
            ) : (
              <Trans>Everyone in {renderEntityName(workspaceName)} can open it.</Trans>
            )}
          </span>
          <span className="block">
            <Trans>Guests still see only the files shared with them.</Trans>
          </span>
        </>
      }
      action={t`Open to everyone`}
      pendingAction={t`Saving`}
      destructive={false}
      pending={change.isPending}
      available={
        people.accessReady &&
        (!isOutdatedBrainAction(change.error) || change.variables?.preview !== audienceRead.preview)
      }
      failure={failure}
      onConfirm={() =>
        change.mutate({
          audience: 'team',
          preview: audienceRead.preview,
        })
      }
    >
      <AccessReadRetry people={people} />
    </ConfirmationDialogContent>
  );
}

const KEEP_LIST_VISIBLE_ROWS = 5;
const NO_ACCESS = 'none';

function MakePrivateDialog({
  people,
  audienceRead,
  closed,
}: {
  readonly people: PeopleContext;
  readonly audienceRead: AudienceRead;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useActionFailure();
  const changed = useAudienceChanged(people, closed);
  const { workspaceName, brainName } = people;
  const directory = useQuery(
    workspacePickablePeopleReadOptions(async () => people.host, people.scope),
  );
  const [picked, setPicked] = useState<ReadonlyMap<string, KeptPerson>>(new Map());
  const headingId = useId();
  const makePrivate = useMutation({
    ...brainMakePrivateOptions(people.host, people.scope),
    onSuccess: () =>
      changed.onSuccess(
        renderLocalizedMessage(msg({ message: 'Only people added can open {brainName}' }), {
          brainName: renderEntityName(brainName),
        }),
      ),
    onError: changed.onError,
  });
  const canAddOwner = people.access.allowsAction('brains.members.add', { owner: true });
  const roles = ROLES.filter((role) => role !== 'owner' || canAddOwner);
  const inherited = audienceRead.inheritedMembers.map(({ userId }) => userId);
  const kept = inherited.flatMap((userId) => {
    const role = picked.get(userId)?.role;
    return role === undefined ? [] : [{ userId, role }];
  });
  const losing = inherited.length - kept.length;
  const entries = new Map((directory.data?.items ?? []).map((entry) => [entry.userId, entry]));
  const rows = inherited
    .flatMap((userId) => entries.get(userId) ?? [])
    .toSorted((a, b) => directoryName(a).localeCompare(directoryName(b)));
  const pickedNames = (userIds: Iterable<string>) =>
    [...userIds].flatMap((userId) => picked.get(userId)?.name ?? []);
  const rejectedPreview =
    isOutdatedBrainAction(makePrivate.error) &&
    makePrivate.variables?.preview === audienceRead.preview;
  const pick = (entry: DirectoryEntry, role: BrainRole | null) => {
    if (!rejectedPreview) makePrivate.reset();
    setPicked((current) => {
      const next = new Map(current);
      if (role === null) next.delete(entry.userId);
      else next.set(entry.userId, { role, name: directoryName(entry) });
      return next;
    });
  };
  const makePrivateFailure = (error: Error): ProseMessage | null => {
    const departed = pickedNames(departedFromWorkspace(error, 'brains.audience.update'));
    if (departed.length > 0) {
      const departedNames = departed;
      return departed.length === 1
        ? namedMessage(
            msg({
              message:
                '{departedNames} is no longer in {workspaceName}. Check the list and try again.',
            }),
            { departedNames, workspaceName },
          )
        : namedMessage(
            msg({
              message:
                '{departedNames} are no longer in {workspaceName}. Check the list and try again.',
            }),
            { departedNames, workspaceName },
          );
    }
    return failureMessage(error, t`Couldn't change who has access. Try again.`);
  };
  const failure = makePrivate.isError ? makePrivateFailure(makePrivate.error) : null;
  const choosing = inherited.length > 0 && directory.data !== undefined;
  const directoryRefreshing = inherited.length > 0 && directory.fetchStatus !== 'idle';
  const directoryFailed =
    inherited.length > 0 &&
    (directory.isError || (!directoryRefreshing && rows.length !== inherited.length));
  return (
    <ConfirmationDialogContent
      title={renderLocalizedMessage(msg({ message: 'Make {brainName} private?' }), {
        brainName: renderEntityName(brainName),
      })}
      description={
        <>
          <span id={headingId} aria-live="polite" className="block font-medium text-foreground">
            {losing === 0 ? (
              <Trans>No one will lose access</Trans>
            ) : (
              <Plural
                value={losing}
                one="# person will lose access"
                other="# people will lose access"
              />
            )}
          </span>
          {choosing ? (
            <span className="mt-0.5 block text-1sm">
              {losing === 0 ? (
                <Trans>Pick a role to keep someone.</Trans>
              ) : (
                <Trans>They aren't added to this brain. Pick a role to keep someone.</Trans>
              )}
            </span>
          ) : null}
        </>
      }
      action={t`Make private`}
      pendingAction={t`Saving`}
      destructive={false}
      size="xl"
      pending={makePrivate.isPending}
      available={!rejectedPreview && people.accessReady && !directoryRefreshing && !directoryFailed}
      failure={failure}
      onConfirm={() =>
        makePrivate.mutate({
          preview: audienceRead.preview,
          keep: kept,
        })
      }
    >
      <AlertDialogBody className="-my-4 flex flex-col">
        {inherited.length === 0 ? null : directory.data === undefined ? (
          directory.isError ? null : (
            <p role="status" className="mt-3 flex items-center gap-2 text-muted-foreground">
              <Spinner aria-hidden="true" className="size-4" />
              <Trans>Loading</Trans>
            </p>
          )
        ) : (
          <div
            className={cn(
              'mt-3 flex min-h-0 flex-col overflow-hidden rounded-lg border',
              rows.length > 2 && 'min-h-28',
            )}
          >
            <Table
              aria-labelledby={headingId}
              containerClassName={cn(
                'max-h-84 min-h-0 scroll-py-4 overflow-y-auto',
                rows.length > KEEP_LIST_VISIBLE_ROWS && 'scroll-fade-mask',
              )}
            >
              <TableHeader className="sr-only">
                <TableRow noHover>
                  <TableHead>
                    <Trans>Name</Trans>
                  </TableHead>
                  <TableHead>
                    <Trans>Role</Trans>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((entry) => (
                  <TableRow noHover key={entry.userId}>
                    <TableCell className="w-full max-w-0">
                      <SettingsPersonCell
                        avatar={
                          <PersonRowAvatar
                            seed={entry.email}
                            name={directoryName(entry)}
                            image={entry.image}
                          />
                        }
                        name={directoryName(entry)}
                        tag={null}
                        detail={entry.email}
                      />
                    </TableCell>
                    <TableCell className="w-px text-end">
                      <KeepRoleMenu
                        name={directoryName(entry)}
                        role={picked.get(entry.userId)?.role ?? null}
                        roles={roles}
                        disabled={makePrivate.isPending}
                        picked={(role) => pick(entry, role)}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        <div className="mt-2 mb-3 flex shrink-0 flex-col gap-2 text-muted-foreground first:mt-3">
          <p>
            <Trans>
              Files shared directly, or opened to everyone in {renderEntityName(workspaceName)},
              stay shared.
            </Trans>
          </p>
          {kept.some((person) => person.role === 'owner') ? (
            <p>
              <Trans>
                Owners can manage the brain's Owners, change who can open it and delete it.
              </Trans>
            </p>
          ) : null}
        </div>
      </AlertDialogBody>
      <AccessReadRetry
        people={people}
        directory={{
          refreshing: directoryRefreshing,
          failed: directoryFailed,
          retry: () => void directory.refetch({ cancelRefetch: false }),
        }}
      />
    </ConfirmationDialogContent>
  );
}

function KeepRoleMenu({
  name,
  role,
  roles,
  disabled,
  picked,
}: {
  readonly name: string;
  readonly role: BrainRole | null;
  readonly roles: readonly BrainRole[];
  readonly disabled: boolean;
  readonly picked: (role: BrainRole | null) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const roleName = role === null ? t`No access` : roleLabel(role);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant={role === null ? 'ghost' : 'outline'}
            size="sm"
            disabled={disabled}
            aria-label={t`${roleName}, role for ${name}`}
          />
        }
      >
        <span className={role === null ? 'text-muted-foreground' : undefined}>{roleName}</span>
        <ChevronDownIcon aria-hidden="true" className="text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuRadioGroup
          value={role ?? NO_ACCESS}
          onValueChange={(value) => {
            if (value === NO_ACCESS) picked(null);
            else if (value === 'owner' || value === 'editor' || value === 'viewer') picked(value);
          }}
        >
          <DropdownMenuRadioItem value={NO_ACCESS} closeOnClick>
            <Trans>No access</Trans>
          </DropdownMenuRadioItem>
          <DropdownMenuSeparator />
          {roles.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice} closeOnClick>
              {roleLabel(choice)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PeopleWithAccess({
  people,
  members,
  heading,
}: {
  readonly people: PeopleContext;
  readonly members: MemberList;
  readonly heading: RefObject<HTMLHeadingElement | null>;
}) {
  const headingId = useId();
  const accountId = people.scope.accountId;
  const compareUsers = selfFirstThenName(accountId);
  const shown = members.items.toSorted((a, b) => compareUsers(a.user, b.user));
  const [confirming, setConfirming] = useState<RowConfirmation | null>(null);
  const confirmingAction =
    useIsMutating({ mutationKey: brainActionKey(brainMemberRemoval, people.scope) }) +
      useIsMutating({ mutationKey: brainActionKey(brainLeave, people.scope) }) +
      useIsMutating({ mutationKey: brainActionKey(brainMemberRoleChange, people.scope) }) +
      useIsMutating({ mutationKey: brainActionKey(brainOwnerAssignment, people.scope) }) >
    0;
  const returnFocus = (source: RefObject<HTMLButtonElement | null>) =>
    source.current?.isConnected === true ? source.current : heading.current;
  const closed = () => setConfirming(null);
  const canAdd = people.access.allowsAction('brains.members.add', { owner: false });
  const listHeading =
    people.audience === 'team' ? (
      <Trans>People with direct access</Trans>
    ) : (
      <Trans>People with access</Trans>
    );
  return (
    <SettingsSearchBlock entry="brainPeople.people">
      <section aria-labelledby={headingId} className="flex flex-col gap-4">
        <header className="flex items-center justify-between gap-4">
          <h2
            ref={heading}
            id={headingId}
            tabIndex={-1}
            className="text-sm font-medium text-foreground focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {listHeading}
          </h2>
          {canAdd ? <InvitePeople people={people} members={members.items} /> : null}
        </header>
        <AccessReadRetry people={people} heading={heading} />
        <SettingsMembersTable caption={listHeading} accountId={accountId}>
          <SettingsTableHeader>
            <SettingsMembersTableNameHead />
            <SettingsMembersTableRoleHead />
            <SettingsMembersTableActionsHead />
          </SettingsTableHeader>
          <TableBody>
            {shown.map((member) => (
              <TableRow noHover key={member.user.userId}>
                <SettingsMembersTablePerson member={member.user} />
                <MemberControls
                  people={people}
                  member={member}
                  you={member.user.userId === accountId}
                  fallbackFocus={heading}
                  confirm={(confirm, returnTo) => setConfirming({ confirm, member, returnTo })}
                />
              </TableRow>
            ))}
          </TableBody>
        </SettingsMembersTable>
        <Confirmation
          open={confirming !== null}
          pending={confirmingAction}
          onOpenChange={(next) => {
            if (!next) closed();
          }}
        >
          {confirming === null ? null : confirming.confirm.kind === 'remove' ? (
            <RemoveDialog
              people={people}
              member={confirming.member}
              listHeading={heading}
              finalFocus={() => returnFocus(confirming.returnTo)}
              closed={closed}
            />
          ) : confirming.confirm.kind === 'leave' ? (
            <LeaveDialog
              people={people}
              accessChanged={
                confirming.confirm.audience !== people.audience ||
                members.items.find((member) => member.user.userId === accountId)?.roleVersion !==
                  confirming.member.roleVersion
              }
              finalFocus={() => returnFocus(confirming.returnTo)}
              closed={closed}
            />
          ) : confirming.confirm.kind === 'owner' ? (
            <MakeOwnerDialog
              people={people}
              person={{
                userId: confirming.member.user.userId,
                roleVersion: confirming.member.roleVersion,
                name: confirming.member.user.name || confirming.member.user.email,
              }}
              finalFocus={() => returnFocus(confirming.returnTo)}
              closed={closed}
            />
          ) : (
            <OwnRoleDialog
              people={people}
              member={confirming.member}
              from={confirming.confirm.from}
              to={confirming.confirm.to}
              finalFocus={() => returnFocus(confirming.returnTo)}
              closed={closed}
            />
          )}
        </Confirmation>
        {shown.some((member) => isRaisedRole(member.role, people.workspaceEdits)) ? (
          <ViewerHasNoEffectNote workspaceName={people.workspaceName} marked />
        ) : null}
      </section>
    </SettingsSearchBlock>
  );
}

type RowConfirm =
  | { readonly kind: 'remove' }
  | { readonly kind: 'leave'; readonly audience: BrainAudience }
  | { readonly kind: 'owner' }
  | { readonly kind: 'self'; readonly from: OpenEnum<BrainRole>; readonly to: BrainRole };

interface RowConfirmation {
  readonly confirm: RowConfirm;
  readonly member: BrainMember;
  readonly returnTo: RefObject<HTMLButtonElement | null>;
}

function MemberControls({
  people,
  member,
  you,
  fallbackFocus,
  confirm,
}: {
  readonly people: PeopleContext;
  readonly member: BrainMember;
  readonly you: boolean;
  readonly fallbackFocus: RefObject<HTMLHeadingElement | null>;
  readonly confirm: (confirm: RowConfirm, returnTo: RefObject<HTMLButtonElement | null>) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const trigger = useRef<HTMLButtonElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const [explainingLeave, setExplainingLeave] = useState(false);
  const name = member.user.name || member.user.email;
  const roleName = roleLabel(shownRole(member.role, people.workspaceEdits));
  const raised = isRaisedRole(member.role, people.workspaceEdits);
  const { workspaceName } = people;
  const capabilities = readMemberCapabilities(member.capabilities);
  const canChangeRole = can(capabilities, 'changeRole');
  const canRemove = can(capabilities, 'remove');
  const onlyOwnerSelf = you && blockedOnlyBy(whyNot(capabilities, 'remove'), 'last_owner');
  const returnFocus = (source: RefObject<HTMLButtonElement | null>) =>
    source.current?.isConnected === true ? source.current : fallbackFocus.current;
  const roleChoices = ROLES.filter(
    (role) => role === member.role || assignableRolesOf(member.capabilities).includes(role),
  );
  const reportFailure = (error: unknown) => {
    if (lostBrain(error)) return;
    const message = failureMessage(
      error,
      namedMessage(msg({ message: "Couldn't change {name}'s role. Try again." }), { name }),
    );
    if (message !== null) toast.show({ title: messageContent(message), tone: 'error' });
  };
  const changed = (role: BrainRole) => {
    const shown = roleLabel(role);
    toast.show({
      title: renderLocalizedMessage(msg({ message: "{name}'s role changed to {shown}" }), {
        name: renderEntityName(name),
        shown,
      }),
      tone: 'success',
    });
  };
  const memberChange = useMutation({
    ...brainActionOptions(people.host, brainMemberRoleChange, people.scope),
    onSuccess: (_data, { role }) => changed(role),
    onError: reportFailure,
  });
  const pending = memberChange.isPending;
  const changeRole = (next: BrainRole) => {
    if (people.readProblem || next === member.role || pending) return;
    if (you) {
      confirm({ kind: 'self', from: member.role, to: next }, trigger);
      return;
    }
    if (next === 'owner') {
      confirm({ kind: 'owner' }, trigger);
      return;
    }
    memberChange.mutate({
      userId: member.user.userId,
      role: next,
      roleVersion: member.roleVersion,
    });
  };
  const showsRoles = canChangeRole && roleChoices.some((role) => role !== member.role);
  return (
    <>
      <TableCell>
        {showsRoles ? (
          <SettingsMemberRole
            label={roleName ?? ''}
            raisedBy={raised ? workspaceName : undefined}
            ref={trigger}
            menu={{
              triggerLabel:
                roleName === null
                  ? t`Role for ${name}`
                  : raised
                    ? t`${roleName}, role for ${name}. Everyone in ${workspaceName} can edit this brain.`
                    : t`${roleName}, role for ${name}`,
              busy: pending,
              content: (
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuRadioGroup
                    value={member.role}
                    onValueChange={(value) => {
                      if (value === 'owner' || value === 'editor' || value === 'viewer')
                        changeRole(value);
                    }}
                  >
                    {roleChoices.map((role) => (
                      <DropdownMenuRadioItem
                        key={role}
                        value={role}
                        closeOnClick
                        disabled={
                          people.readProblem || pending || isRaisedRole(role, people.workspaceEdits)
                        }
                      >
                        {roleLabel(role)}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  {people.workspaceEdits ? (
                    <ViewerHasNoEffectNote
                      workspaceName={workspaceName}
                      marked={false}
                      className="max-w-64 border-t px-2 pt-2 pb-1.5"
                    />
                  ) : null}
                </DropdownMenuContent>
              ),
            }}
          />
        ) : (
          <SettingsMemberRole
            label={roleName ?? ''}
            raisedBy={raised ? workspaceName : undefined}
          />
        )}
      </TableCell>
      <TableCell>
        {canChangeRole || canRemove || you ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  ref={actionsTrigger}
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`More actions for ${name}`}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuGroup>
                {you ? (
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={!people.accessReady}
                    onClick={() => {
                      if (onlyOwnerSelf) setExplainingLeave(true);
                      else confirm({ kind: 'leave', audience: people.audience }, actionsTrigger);
                    }}
                  >
                    <Trans>Leave brain</Trans>
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={!people.accessReady || !canRemove}
                    onClick={() => {
                      confirm({ kind: 'remove' }, actionsTrigger);
                    }}
                  >
                    {people.audience === 'restricted' ? (
                      <Trans>Remove from brain</Trans>
                    ) : (
                      <Trans>Remove role</Trans>
                    )}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </TableCell>
      {onlyOwnerSelf ? (
        <OnlyOwnerLeave
          brainName={people.brainName}
          open={explainingLeave}
          finalFocus={() => returnFocus(actionsTrigger)}
          closed={() => setExplainingLeave(false)}
        />
      ) : null}
    </>
  );
}

function confirmedRoleChangeOptions(people: PeopleContext) {
  return {
    ...brainActionOptions(people.host, brainMemberRoleChange, people.scope),
    mutationKey: [...brainActionKey(brainMemberRoleChange, people.scope), 'confirmed'],
  };
}

function MakeOwnerDialog({
  people,
  person,
  finalFocus,
  closed,
}: {
  readonly people: PeopleContext;
  readonly person: { readonly userId: string; readonly name: string; readonly roleVersion: string };
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const { name, userId } = person;
  const { brainName } = people;
  const roleChange = useMutation({
    ...confirmedRoleChangeOptions(people),
    onSuccess: () => {
      toast.show({
        title: renderLocalizedMessage(msg({ message: '{name} is now an Owner of {brainName}' }), {
          name: renderEntityName(name),
          brainName: renderEntityName(brainName),
        }),
        tone: 'success',
      });
      closed();
    },
    onError: (error: Error) => void lostBrain(error),
  });
  const failure = roleChange.isError
    ? failureMessage(
        roleChange.error,
        namedMessage(msg({ message: "Couldn't make {name} an Owner of {brainName}. Try again." }), {
          name,
          brainName,
        }),
      )
    : null;
  return (
    <ConfirmationDialogContent
      title={renderLocalizedMessage(msg({ message: 'Make {name} an Owner of {brainName}?' }), {
        name: renderEntityName(name),
        brainName: renderEntityName(brainName),
      })}
      description={
        <Trans>
          As an Owner, {renderEntityName(name)} can manage the brain's Owners, change who can open
          it and delete it. You stay an Owner.
        </Trans>
      }
      action={t`Make Owner`}
      pendingAction={t`Making Owner`}
      destructive={false}
      available={people.accessReady && !isOutdatedBrainAction(roleChange.error)}
      pending={roleChange.isPending}
      failure={failure}
      finalFocus={finalFocus}
      onConfirm={() =>
        roleChange.mutate({ userId, role: 'owner', roleVersion: person.roleVersion })
      }
    >
      <AccessReadRetry people={people} />
    </ConfirmationDialogContent>
  );
}

function OwnRoleDialog({
  people,
  member,
  from,
  to,
  finalFocus,
  closed,
}: {
  readonly people: PeopleContext;
  readonly member: BrainMember;
  readonly from: OpenEnum<BrainRole>;
  readonly to: BrainRole;
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const name = member.user.name || member.user.email;
  const { brainName } = people;
  const role = roleLabel(to);
  const change = useMutation({
    ...confirmedRoleChangeOptions(people),
    onSuccess: () => {
      const shown = role;
      toast.show({
        title: renderLocalizedMessage(msg({ message: "{name}'s role changed to {shown}" }), {
          name: renderEntityName(name),
          shown,
        }),
        tone: 'success',
      });
      closed();
    },
    onError: (error) => void lostBrain(error),
  });
  const description =
    from === 'owner'
      ? to === 'viewer'
        ? renderLocalizedMessage(
            msg({
              message:
                "You'll only be able to read {brainName}, and only an Owner can make you an Owner again.",
            }),
            { brainName: renderEntityName(brainName) },
          )
        : renderLocalizedMessage(
            msg({ message: 'Only an Owner can make you an Owner of {brainName} again.' }),
            { brainName: renderEntityName(brainName) },
          )
      : from === 'editor' && to === 'viewer'
        ? renderLocalizedMessage(
            msg({
              message:
                "You'll only be able to read {brainName}. Only an Owner or Editor can give you edit access again.",
            }),
            { brainName: renderEntityName(brainName) },
          )
        : undefined;
  const failure = change.isError
    ? failureMessage(
        change.error,
        namedMessage(msg({ message: "Couldn't change {name}'s role. Try again." }), { name }),
      )
    : null;
  return (
    <ConfirmationDialogContent
      title={t`Change your role to ${role}?`}
      description={description}
      action={t`Change role`}
      pendingAction={t`Changing role`}
      destructive
      available={people.accessReady && !isOutdatedBrainAction(change.error)}
      pending={change.isPending}
      failure={failure}
      finalFocus={finalFocus}
      onConfirm={() =>
        change.mutate({ userId: member.user.userId, role: to, roleVersion: member.roleVersion })
      }
    >
      <AccessReadRetry people={people} />
    </ConfirmationDialogContent>
  );
}

function OnlyOwnerLeave({
  brainName,
  open,
  finalFocus,
  closed,
}: {
  readonly brainName: string;
  readonly open: boolean;
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closed();
      }}
    >
      <DialogContent finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>
            {renderLocalizedMessage(msg({ message: "You can't leave {brainName} yet" }), {
              brainName: renderEntityName(brainName),
            })}
          </DialogTitle>
          <DialogDescription>
            {renderLocalizedMessage(
              msg({
                message:
                  "You're the only Owner of {brainName}. Make someone else an Owner first, then leave.",
              }),
              { brainName: renderEntityName(brainName) },
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogCancel>
            <Trans>Got it</Trans>
          </DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({
  people,
  member,
  listHeading,
  finalFocus,
  closed,
}: {
  readonly people: PeopleContext;
  readonly member: BrainMember;
  readonly listHeading: RefObject<HTMLHeadingElement | null>;
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const name = member.user.name || member.user.email;
  const { brainName, workspaceName } = people;
  const restricted = people.audience === 'restricted';
  const removedMember = useRef(false);
  const removed = () => {
    removedMember.current = true;
    toast.show({
      title: restricted
        ? renderLocalizedMessage(msg({ message: '{name} removed' }), {
            name: renderEntityName(name),
          })
        : renderLocalizedMessage(msg({ message: "{name}'s role removed" }), {
            name: renderEntityName(name),
          }),
      tone: 'success',
    });
    closed();
  };
  const removal = useMutation({
    ...brainActionOptions(people.host, brainMemberRemoval, people.scope),
    onSuccess: removed,
    onError: (error) => void lostBrain(error),
  });
  const pending = removal.isPending;
  const failure = removal.isError
    ? failureMessage(
        removal.error,
        namedMessage(msg({ message: "Couldn't remove {name}. Try again." }), { name }),
      )
    : null;
  return (
    <ConfirmationDialogContent
      title={
        restricted
          ? renderLocalizedMessage(msg({ message: 'Remove {name} from {brainName}?' }), {
              name: renderEntityName(name),
              brainName: renderEntityName(brainName),
            })
          : renderLocalizedMessage(msg({ message: "Remove {name}'s role?" }), {
              name: renderEntityName(name),
            })
      }
      description={
        restricted
          ? t`They lose access to it.`
          : renderLocalizedMessage(
              msg({ message: 'They keep Editor access as a member of {workspaceName}.' }),
              { workspaceName: renderEntityName(workspaceName) },
            )
      }
      action={restricted ? t`Remove` : t`Remove role`}
      pendingAction={t`Removing`}
      destructive
      available={people.accessReady && !isOutdatedBrainAction(removal.error)}
      pending={pending}
      failure={failure}
      finalFocus={() => (removedMember.current ? listHeading.current : finalFocus())}
      onConfirm={() =>
        removal.mutate({ userId: member.user.userId, roleVersion: member.roleVersion })
      }
    >
      <AccessReadRetry people={people} />
    </ConfirmationDialogContent>
  );
}

function LeaveDialog({
  people,
  accessChanged,
  finalFocus,
  closed,
}: {
  readonly people: PeopleContext;
  readonly accessChanged: boolean;
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const { brainName, workspaceName } = people;
  const restricted = people.audience === 'restricted';
  const leave = useMutation({
    ...brainActionOptions(people.host, brainLeave, people.scope),
    onSuccess: () => {
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'You left {brainName}' }), {
          brainName: renderEntityName(brainName),
        }),
        tone: 'success',
      });
      closed();
      if (restricted) people.lostAccess();
    },
    onError: (error) => void lostBrain(error),
  });
  const stale =
    accessChanged ||
    (leave.error instanceof BrainActionError && leave.error.failure.kind === 'misaddressed');
  const failure = leave.isError
    ? failureMessage(
        leave.error,
        namedMessage(msg({ message: "Couldn't leave {brainName}. Try again." }), { brainName }),
      )
    : accessChanged && leave.isIdle
      ? t`Who has access changed. Check the list and try again.`
      : null;
  return (
    <ConfirmationDialogContent
      title={renderLocalizedMessage(msg({ message: 'Leave {brainName}?' }), {
        brainName: renderEntityName(brainName),
      })}
      description={
        restricted
          ? t`You'll lose access to it.`
          : renderLocalizedMessage(
              msg({ message: 'You keep Editor access as a member of {workspaceName}.' }),
              { workspaceName: renderEntityName(workspaceName) },
            )
      }
      action={t`Leave`}
      pendingAction={t`Leaving`}
      destructive
      available={people.accessReady && !stale && !brainActionOutcomeUnknown(leave.error)}
      pending={leave.isPending}
      failure={failure}
      finalFocus={finalFocus}
      onConfirm={() => leave.mutate({ audience: people.audience })}
    >
      <AccessReadRetry people={people} />
    </ConfirmationDialogContent>
  );
}

function InvitePeople({
  people,
  members,
}: {
  readonly people: PeopleContext;
  readonly members: readonly BrainMember[];
}) {
  const [open, setOpen] = useState(false);
  const failureMessage = useActionFailure();
  const lostBrain = useLostBrain(people);
  const inviting =
    useIsMutating({ mutationKey: brainActionKey(brainMembersAddition, people.scope) }) +
      useIsMutating({
        mutationKey: workspaceActionKey(invitationCreation, {
          layer: 'workspace',
          accountId: people.scope.accountId,
          workspaceId: people.scope.workspaceId,
        }),
      }) >
    0;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!inviting) setOpen(next);
      }}
    >
      <DialogTrigger render={<Button />}>
        <Trans>Invite people</Trans>
      </DialogTrigger>
      {open ? (
        <BrainInviteForm
          host={people.host}
          scope={people.scope}
          workspaceName={people.workspaceName}
          brainName={people.brainName}
          restricted={people.audience === 'restricted'}
          workspaceEdits={people.workspaceEdits}
          canAddOwner={people.access.allowsAction('brains.members.add', { owner: true })}
          members={members}
          accessReady={people.accessReady}
          accessRetry={<AccessReadRetry people={people} />}
          failureMessage={failureMessage}
          lostBrain={lostBrain}
          finished={() => setOpen(false)}
        />
      ) : null}
    </Dialog>
  );
}

function directoryName(entry: DirectoryEntry): string {
  return entry.name || entry.email;
}
