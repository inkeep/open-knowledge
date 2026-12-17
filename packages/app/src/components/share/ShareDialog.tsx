import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Eye, SearchIcon } from 'lucide-react';
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  type Ref,
  type RefObject,
  use,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  ConfirmationAction,
  ConfirmationFailure,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { InvitationLinkCopyButton } from '@/components/copy/InvitationLinkCopyButton';
import { renderEntityName } from '@/components/entity-name';
import { showFailureToast } from '@/components/failure-toast';
import { PeopleChipsField, PeopleOption } from '@/components/PeopleChipsField';
import {
  EmailRowAvatar,
  PendingPersonAvatar,
  PersonRow,
  PersonRowAvatar,
} from '@/components/PersonRow';
import { PublishTab, UnpublishConfirm } from '@/components/publish/PublishTab';
import { ManagePeopleLinkContext } from '@/components/share/manage-people-link';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/base-tabs';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { TextLinkButton } from '@/components/ui/text-link';
import { shownRole } from '@/lib/data/raised-access';
import type { InvitationLinkNeeded } from '@/lib/invitation-email-state';
import { announceInvitationEmail, invitationLinkMessage } from '@/lib/invitation-email-toast';
import { pageTitleOf } from '@/lib/listed-entry';
import {
  clientOutdatedGuidance,
  unknownGeneralAccessGuidance,
  unknownSharingGuidance,
  unknownTeamGeneralAccessGuidance,
} from '@/lib/public-api-guidance';
import { REASON_COPY } from '@/lib/reason-copy';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type LinkAudience, linkAudienceOf } from '@/lib/share/page-audience';
import {
  addViewers,
  inviteByEmail,
  isBlockedAccessRead,
  removeViewer,
  revokeInvitation,
  type ShareActionFailure,
  setGeneralAccess,
  shareFailureOf,
} from '@/lib/share/share-actions';
import {
  chooseTypedRecipients,
  directoryImage,
  recipientKey,
  type ShareAudience,
  type ShareRow,
  type ShareSuggestion,
  shareDeliveryOf,
  shareRows,
  shareSuggestions,
} from '@/lib/share/share-people';
import type { GeneralAccess } from '@/lib/share/share-reads';
import { absoluteTime } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { RaisedMark, ViewerHasNoEffectNote } from '@/settings/kit/raised-access';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { ShareAudienceIcon, ShareCopyLinkButton } from './ShareControl';
import { allPeopleHeightOf, type RemovableShareRow } from './share-dialog-state';
import type { ShareDocumentModel } from './use-share-document';

const SHOWN_ROWS = 5;

const NotEmailedLinksContext = createContext<ReadonlyMap<string, InvitationLinkNeeded>>(new Map());

function rowKey(row: ShareRow): string {
  return row.kind === 'invited' ? `invited:${row.invitationId}` : `${row.kind}:${row.userId}`;
}

function rowLabel(row: ShareRow): string {
  return row.kind === 'invited' ? row.email : row.name;
}

function rowMatches(row: ShareRow, needle: string): boolean {
  if (needle === '') return true;
  const fields = row.kind === 'invited' ? [row.email] : [row.name, row.email ?? ''];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

function useFailureMessage(): (failure: ShareActionFailure, tryAgain: string) => string {
  const { t, i18n } = useLingui();
  return (failure, tryAgain) => {
    switch (failure.kind) {
      case 'signed-out':
        return t`Sign in again to share this page.`;
      case 'refused':
        return t`You can no longer share this page.`;
      case 'read-only':
        return t(REASON_COPY.workspace_read_only());
      case 'changed':
        return t`Access to this page changed. Try again.`;
      case 'conflict':
        return tryAgain;
      case 'sharing-conflict':
        return t`Could not make this change.`;
      case 'brain-access-blocked':
        return t`Access to this page can't change until we fix a problem with its brain.`;
      case 'already-member':
        return t`This person is already a member of this workspace and can't be invited by email. Try again once the member list loads.`;
      case 'known-guest':
        return tryAgain;
      case 'client-outdated':
        return clientOutdatedGuidance();
      case 'limit': {
        const time = absoluteTime(failure.retryAt, i18n.locale, 'mediumDateTime') ?? '';
        return t`Not shared: you reached a sharing limit. Try again after ${time}.`;
      }
      case 'unanswered':
        return t`Could not confirm the change. Check who has access before trying again.`;
      case 'failed':
        return tryAgain;
    }
  };
}

export function ShareDialog({
  model,
  returnFocus,
}: {
  model: ShareDocumentModel;
  returnFocus: () => HTMLElement | null;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [removalPending, setRemovalPending] = useState(false);
  const [openSeen, setOpenSeen] = useState(model.open);
  if (openSeen !== model.open) {
    setOpenSeen(model.open);
    setRemovalPending(false);
  }
  const allPeopleHeight = allPeopleHeightOf(model.view);
  if (model.documentPath === null) return null;
  return (
    <Dialog
      open={model.open}
      onOpenChange={(next) => {
        if (removalPending) return;
        if (!next && model.view.kind === 'confirm-removal')
          model.sendView({ kind: 'removal-ended' });
        else model.setOpen(next);
      }}
    >
      <DialogContent
        ref={contentRef}
        finalFocus={returnFocus}
        closeDisabled={removalPending}
        className={cn(
          'top-18 [--ok-dialog-max-height:calc(100dvh_-_6.5rem_-_var(--ok-toast-room,0px))] translate-y-0 gap-4 has-[[data-share-confirmation]]:h-auto sm:max-w-xl',
          allPeopleHeight !== null && 'h-(--share-dialog-height)',
        )}
        style={
          allPeopleHeight === null
            ? undefined
            : ({ '--share-dialog-height': `${allPeopleHeight}px` } as CSSProperties)
        }
        data-testid="share-dialog"
      >
        <ShareDialogViews
          key={model.documentPath}
          model={model}
          contentRef={contentRef}
          onRemovalPendingChange={setRemovalPending}
          documentPath={model.documentPath}
        />
      </DialogContent>
    </Dialog>
  );
}

function ShareDialogViews({
  model,
  contentRef,
  onRemovalPendingChange,
  documentPath,
}: {
  model: ShareDocumentModel;
  contentRef: RefObject<HTMLDivElement | null>;
  onRemovalPendingChange: (pending: boolean) => void;
  documentPath: string;
}) {
  const { view, sendView } = model;
  const allPeopleOpen = allPeopleHeightOf(view) !== null;
  const removed = view.kind === 'share' || view.kind === 'all-people' ? view.removed : null;
  const startRemoval = (row: RemovableShareRow) => sendView({ kind: 'removal-started', row });
  const { t } = useLingui();
  const failureMessage = useFailureMessage();
  const [chosen, setChosen] = useState<readonly ShareSuggestion[]>([]);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [notEmailedLinks, setNotEmailedLinks] = useState<ReadonlyMap<string, InvitationLinkNeeded>>(
    () => new Map(),
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const peopleSearchRef = useRef<HTMLInputElement>(null);
  const [peopleSearch, setPeopleSearch] = useState('');
  const seeAllRef = useRef<HTMLButtonElement>(null);
  const returningFromAllPeople = useRef(false);
  const docTitle = pageTitleOf(documentPath);
  const rolesKnown = model.brainRolesState === 'not-needed' || model.brainRolesState === 'ready';
  const rows =
    model.access.data !== undefined && model.invitations.data !== undefined && rolesKnown
      ? shareRows(model.access.data, model.invitations.data, model.brainRoles, model.workspaceEdits)
      : null;
  const linkAudience = linkAudienceOf(
    model,
    rows === null || model.selfId === null || model.access.data?.otherGrants?.length
      ? null
      : rows.some((row) => row.kind === 'invited' || row.userId !== model.selfId),
  );

  const send = async () => {
    const target = model.target;
    if (target === null || sending || chosen.length === 0) return;
    setSending(true);
    setSendError(null);
    const delivery = shareDeliveryOf(
      chosen,
      chosen.some((recipient) => recipient.kind === 'email')
        ? await model.loadMembers('cached')
        : null,
    );
    const [accountResult, ...emailResults] = await Promise.allSettled([
      delivery.direct.length === 0
        ? Promise.resolve()
        : addViewers(target, [...new Set(delivery.direct.map(({ userId }) => userId))]),
      ...delivery.invited.map((recipient) => inviteByEmail(target, recipient.email)),
    ]);
    const outcomes = [
      ...delivery.direct.map(({ recipient }) => ({ recipient, result: accountResult })),
      ...delivery.invited.map((recipient, index) => ({ recipient, result: emailResults[index] })),
    ];
    const notEmailed = delivery.invited.flatMap((recipient, index) => {
      const result = emailResults[index];
      return result?.status === 'fulfilled' && result.value.delivery.kind !== 'sent'
        ? [
            {
              recipient,
              invitationId: result.value.invitationId,
              delivery: result.value.delivery,
            },
          ]
        : [];
    });
    if (notEmailed.length > 0)
      setNotEmailedLinks(
        (current) =>
          new Map([
            ...current,
            ...notEmailed.flatMap(({ invitationId, delivery }) =>
              invitationId === null ? [] : [[invitationId, delivery] as const],
            ),
          ]),
      );
    const directName = new Map(
      delivery.direct.map(({ recipient, name }) => [recipientKey(recipient), name]),
    );
    const refusals = outcomes.flatMap(({ recipient, result }) =>
      result?.status === 'rejected' ? [{ recipient, failure: shareFailureOf(result.reason) }] : [],
    );
    const refusedMembers = refusals
      .filter(({ failure }) => failure.kind === 'already-member')
      .map(({ recipient }) => recipient);
    const knownGuests = refusals.flatMap(({ recipient, failure }) =>
      failure.kind === 'known-guest'
        ? [{ recipient, userId: failure.userId, name: recipient.email }]
        : [],
    );
    const resolved = [
      ...(refusedMembers.length > 0
        ? shareDeliveryOf(refusedMembers, await model.loadMembers('fresh')).direct
        : []),
      ...knownGuests,
    ];
    if (resolved.length > 0) {
      const [retried] = await Promise.allSettled([
        addViewers(target, [...new Set(resolved.map(({ userId }) => userId))]),
      ]);
      for (const { recipient, name } of resolved) {
        const index = outcomes.findIndex((outcome) => outcome.recipient === recipient);
        outcomes[index] = { recipient, result: retried };
        directName.set(recipientKey(recipient), name);
      }
    }
    const rejections = outcomes.flatMap(({ recipient, result }) =>
      result.status === 'rejected' ? [{ recipient, failure: shareFailureOf(result.reason) }] : [],
    );
    const failed = rejections.map(({ recipient }) => recipient);
    const sent = chosen.filter((recipient) => !failed.includes(recipient));
    const sentKeys = new Set(sent.map(recipientKey));
    setChosen((current) => current.filter((recipient) => !sentKeys.has(recipientKey(recipient))));
    setSending(false);
    inputRef.current?.focus();
    const notEmailedKeys = new Set(notEmailed.map(({ recipient }) => recipientKey(recipient)));
    const announced = sent.filter((recipient) => !notEmailedKeys.has(recipientKey(recipient)));
    const sharedCount = announced.filter((recipient) =>
      directName.has(recipientKey(recipient)),
    ).length;
    const invitedCount = announced.length - sharedCount;
    if (announced.length === 1) {
      const name = directName.get(recipientKey(announced[0])) ?? announced[0].email;
      toast.show({
        title:
          sharedCount === 0
            ? renderLocalizedMessage(msg({ message: 'Invite sent to {name}' }), {
                name: renderEntityName(name),
              })
            : renderLocalizedMessage(msg({ message: 'Shared with {name}' }), {
                name: renderEntityName(name),
              }),
        tone: 'success',
      });
    } else if (announced.length > 1) {
      toast.show({
        title:
          sharedCount === 0
            ? t`${plural(announced.length, { one: 'Invite sent to # person', other: 'Invites sent to # people' })}`
            : invitedCount === 0
              ? t`${plural(announced.length, { one: 'Shared with # person', other: 'Shared with # people' })}`
              : t`${plural(sharedCount, { one: 'Shared with # person', other: 'Shared with # people' })} and ${plural(invitedCount, { one: 'invited # other', other: 'invited # others' })}`,
        tone: 'success',
      });
    }
    for (const { recipient, delivery } of notEmailed)
      announceInvitationEmail('created', recipient.email, delivery);
    if (rejections.length > 0) {
      const known = rejections.find(({ failure }) => failure.kind !== 'unanswered');
      const unconfirmed = rejections.find(({ failure }) => failure.kind === 'unanswered');
      const fallback = t`Couldn't share this page. Try again.`;
      const message = [known, unconfirmed]
        .filter((rejection) => rejection !== undefined)
        .map(({ failure }) => failureMessage(failure, fallback))
        .join(' ');
      setSendError(message);
      if (inputRef.current?.checkVisibility()) {
        showFailureToast(message);
      } else {
        toast.show({ title: message, tone: 'error' });
      }
    }
  };

  useEffect(() => {
    if (allPeopleOpen || !returningFromAllPeople.current) return;
    returningFromAllPeople.current = false;
    (seeAllRef.current ?? inputRef.current)?.focus();
  }, [allPeopleOpen]);

  useEffect(() => {
    if (removed === null) return;
    const key = rowKey(removed);
    const trigger = Array.from(
      contentRef.current?.querySelectorAll<HTMLButtonElement>('[data-share-access-row]') ?? [],
    ).find((element) => element.dataset.shareAccessRow === key);
    (trigger ?? peopleSearchRef.current ?? inputRef.current)?.focus();
  }, [removed, contentRef]);

  if (view.kind === 'confirm-removal')
    return (
      <AccessRemoval
        row={view.row}
        model={model}
        close={() => sendView({ kind: 'removal-ended' })}
        onPendingChange={onRemovalPendingChange}
      />
    );

  if (view.kind === 'confirm-unpublish')
    return (
      <UnpublishConfirm
        publish={model.publish}
        docTitle={docTitle}
        onDone={(unpublished) => sendView({ kind: 'unpublish-ended', unpublished })}
      />
    );

  if (view.kind === 'all-people')
    return (
      <NotEmailedLinksContext value={notEmailedLinks}>
        <AllPeopleView
          rows={rows ?? []}
          model={model}
          search={peopleSearch}
          onSearchChange={setPeopleSearch}
          searchRef={peopleSearchRef}
          onRemove={startRemoval}
          onBack={() => {
            setPeopleSearch('');
            returningFromAllPeople.current = true;
            sendView({ kind: 'back-chosen' });
          }}
        />
      </NotEmailedLinksContext>
    );

  return (
    <Tabs
      value={model.tab}
      onValueChange={(value) => {
        if (value !== 'share' && value !== 'publish') return;
        model.setTab(value);
      }}
      className="contents"
    >
      <DialogHeader className="-mx-6 -mt-4 border-b px-6 pe-12">
        <DialogTitle className="sr-only">
          <Trans>Share {docTitle}</Trans>
        </DialogTitle>
        <TabsList>
          <TabsTrigger value="share" data-testid="share-tab-share">
            <Trans>Share</Trans>
          </TabsTrigger>
          <TabsTrigger value="publish" data-testid="share-tab-publish">
            <Trans>Publish</Trans>
          </TabsTrigger>
        </TabsList>
      </DialogHeader>
      <TabsContent value="publish" className="flex min-h-0 flex-1 flex-col gap-4">
        <PublishTab
          publish={model.publish}
          initialFocus={view.kind === 'publish' ? view.focus : null}
          onUnpublish={() => sendView({ kind: 'unpublish-started' })}
        />
      </TabsContent>
      <TabsContent value="share" className="flex min-h-0 flex-1 flex-col gap-4">
        <DialogBody className="flex flex-col gap-5">
          <AddPeopleField
            model={model}
            inputRef={inputRef}
            chosen={chosen}
            onChosenChange={(next) => {
              setChosen(next);
              setSendError(null);
            }}
            disabled={model.target === null || model.access.data === undefined}
            sending={sending}
            error={sendError}
            onSubmit={() => void send()}
          />
          <NotEmailedLinksContext value={notEmailedLinks}>
            <PeopleWithAccess
              rows={rows}
              model={model}
              loadFailed={
                model.access.isError ||
                model.invitations.isError ||
                model.brainRolesState === 'failed'
              }
              onSeeAll={() => {
                contentRef.current?.focus();
                sendView({
                  kind: 'see-all-chosen',
                  height: contentRef.current?.offsetHeight ?? 0,
                });
              }}
              seeAllRef={seeAllRef}
              onRemove={startRemoval}
            />
          </NotEmailedLinksContext>
          {model.generalAccessState === 'personal' ? null : (
            <GeneralAccessSection model={model} docTitle={docTitle} />
          )}
        </DialogBody>
        <DialogFooter className="flex-col sm:items-center sm:gap-3">
          {linkAudience === null ? null : (
            <LinkAudienceNote audience={linkAudience} workspaceName={model.workspaceName} />
          )}
          <div className="flex flex-col sm:ms-auto">
            <ShareCopyLinkButton model={model} size="default" />
          </div>
        </DialogFooter>
      </TabsContent>
    </Tabs>
  );
}

function LinkAudienceNote({
  audience,
  workspaceName,
}: {
  audience: LinkAudience;
  workspaceName: string | null;
}) {
  return (
    <p className="text-1sm text-muted-foreground" data-testid="share-link-audience">
      {linkAudienceCopy(audience, workspaceName)}
    </p>
  );
}

function linkAudienceCopy(audience: LinkAudience, workspaceName: string | null): ReactNode {
  switch (audience) {
    case 'only-you':
      return <Trans>Only you can open this link</Trans>;
    case 'people-invited':
      return <Trans>Only people invited can open this link</Trans>;
    case 'people-with-access':
      return <Trans>Only people with access can open this link</Trans>;
    case 'workspace':
      return workspaceName === null ? (
        <Trans>Everyone in the workspace can open this link</Trans>
      ) : (
        <Trans>Everyone in {renderEntityName(workspaceName)} can open this link</Trans>
      );
    default:
      return assertNeverLinkAudience(audience);
  }
}

function assertNeverLinkAudience(audience: never): never {
  throw new Error(`Unhandled link audience: ${JSON.stringify(audience)}`);
}

function AddPeopleField({
  model,
  inputRef,
  chosen,
  onChosenChange,
  disabled,
  sending,
  error,
  onSubmit,
}: {
  model: ShareDocumentModel;
  inputRef: Ref<HTMLInputElement>;
  chosen: readonly ShareSuggestion[];
  onChosenChange: (next: readonly ShareSuggestion[]) => void;
  disabled: boolean;
  sending: boolean;
  error: string | null;
  onSubmit: () => void;
}) {
  const [query, setQuery] = useState('');
  const context =
    model.access.data === undefined
      ? null
      : {
          access: model.access.data,
          invitations: model.invitations.data ?? [],
          members: model.members,
          chosen,
          selfId: model.selfId,
        };
  const suggestions = context === null ? [] : shareSuggestions({ ...context, query });
  const label = (recipient: ShareSuggestion) =>
    recipient.kind === 'account' ? recipient.name : recipient.email;
  const commitTyped = (text: string): boolean => {
    if (context === null) return false;
    const typed = chooseTypedRecipients({ ...context, text });
    if (typed === null) return false;
    if (typed.added.length > 0) onChosenChange([...chosen, ...typed.added]);
    setQuery(typed.left);
    return true;
  };
  return (
    <PeopleChipsField
      options={suggestions}
      chosen={chosen}
      onChosenChange={onChosenChange}
      query={query}
      onQueryChange={setQuery}
      keyOf={recipientKey}
      labelOf={label}
      optionDisabled={(suggestion) => suggestion.access !== null}
      chipTag={(recipient) =>
        recipient.kind === 'email' && recipient.guest ? (
          <Badge variant="gray" className="text-2xs">
            <Trans>Guest</Trans>
          </Badge>
        ) : null
      }
      renderOption={(suggestion) => (
        <PeopleOption
          avatar={
            suggestion.kind === 'account' ? (
              <PersonRowAvatar
                seed={suggestion.email}
                name={suggestion.name}
                image={directoryImage(model.members, suggestion.userId)}
              />
            ) : (
              <EmailRowAvatar />
            )
          }
          name={label(suggestion)}
          detail={suggestion.kind === 'account' ? suggestion.email : null}
          status={
            suggestion.access === 'has' ? (
              <Trans>Has access</Trans>
            ) : suggestion.access === 'invited' ? (
              <Trans>Invited</Trans>
            ) : suggestion.kind === 'email' && suggestion.guest ? (
              <Trans>Guest</Trans>
            ) : null
          }
        />
      )}
      noMatches={<Trans>Keep typing an email</Trans>}
      role={
        <>
          <Eye aria-hidden="true" className="size-3.5" />
          <Trans context="access role">Viewer</Trans>
        </>
      }
      action={
        <Button
          type="button"
          size="lg"
          data-testid="share-send"
          disabled={chosen.length === 0}
          aria-disabled={sending || undefined}
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          onClick={onSubmit}
        >
          {sending ? <Spinner aria-hidden="true" /> : null}
          <span>
            <Trans>Invite</Trans>
          </span>
        </Button>
      }
      commitTyped={commitTyped}
      disabled={disabled}
      inputRef={inputRef}
      hint={<AddPeopleHint chosen={chosen} />}
      error={error}
      onSubmit={onSubmit}
    />
  );
}

function AddPeopleHint({ chosen }: { chosen: readonly ShareSuggestion[] }) {
  const byAccount = chosen.some((recipient) => recipient.kind === 'account');
  const byEmail = chosen.some((recipient) => recipient.kind === 'email');
  if (byAccount && byEmail)
    return (
      <Trans>
        People in your workspace can open it right away. We’ll email the others a link to this page.
      </Trans>
    );
  if (byAccount) return <Trans>They’ll be notified and can open it right away.</Trans>;
  return <Trans>We’ll email them a link to this page.</Trans>;
}

function SectionLabel({
  children,
  id,
  action,
}: {
  children: ReactNode;
  id?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex h-5 items-center justify-between gap-2">
      <h3 id={id} className="font-mono text-2xs text-muted-foreground uppercase tracking-wider">
        {children}
      </h3>
      {action}
    </div>
  );
}

function LoadFailedNote({ model }: { model: ShareDocumentModel }) {
  if (isBlockedAccessRead(model.access.error))
    return (
      <p className="py-2 text-1sm text-muted-foreground">
        <Trans>Access to this page can't change until we fix a problem with its brain.</Trans>
      </p>
    );
  return (
    <p className="py-2 text-1sm text-muted-foreground">
      <Trans>Could not load who has access.</Trans>{' '}
      <TextLinkButton
        onClick={() => {
          void model.access.refetch();
          void model.invitations.refetch();
          if (model.brainMembers.isError) void model.brainMembers.refetch();
          if (model.workspaces.isError) void model.workspaces.refetch();
        }}
      >
        <Trans>Try again</Trans>
      </TextLinkButton>
    </p>
  );
}

function PeopleWithAccess({
  rows,
  model,
  loadFailed,
  onSeeAll,
  seeAllRef,
  onRemove,
}: {
  rows: readonly ShareRow[] | null;
  model: ShareDocumentModel;
  loadFailed: boolean;
  onSeeAll: () => void;
  seeAllRef: Ref<HTMLButtonElement>;
  onRemove: (row: RemovableShareRow) => void;
}) {
  return (
    <section className="flex flex-col">
      {rows === null ? (
        <SectionLabel>
          <Trans>People with access</Trans>
        </SectionLabel>
      ) : null}
      {rows === null ? (
        loadFailed ? (
          <LoadFailedNote model={model} />
        ) : (
          <div className="flex flex-col gap-2 py-1" role="status" aria-busy="true">
            <span className="sr-only">
              <Trans>Loading</Trans>
            </span>
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        )
      ) : (
        <>
          {loadFailed ? <LoadFailedNote model={model} /> : null}
          <AccessRows rows={rows} limit={SHOWN_ROWS} model={model} onRemove={onRemove} />
          {rows.length > SHOWN_ROWS ? (
            <Button
              ref={seeAllRef}
              type="button"
              variant="ghost"
              size="sm"
              className="-ms-2 mt-2 self-start"
              onClick={onSeeAll}
            >
              <Trans>See all {rows.length}</Trans>
              <ChevronRight aria-hidden="true" />
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}

function AccessRows({
  rows,
  limit,
  model,
  onRemove,
}: {
  rows: readonly ShareRow[];
  limit?: number;
  model: ShareDocumentModel;
  onRemove: (row: RemovableShareRow) => void;
}) {
  const { t } = useLingui();
  const allFromBrain = rows.filter((row) => row.kind === 'inherited');
  const allDirect = rows.filter((row) => row.kind !== 'inherited');
  const directRoom =
    limit === undefined ? allDirect.length : allFromBrain.length > 0 ? limit - 1 : limit;
  const direct = allDirect.slice(0, directRoom);
  const fromBrain =
    limit === undefined ? allFromBrain : allFromBrain.slice(0, limit - direct.length);
  const workspaceName = model.workspaceEdits ? model.workspaceName : null;
  const raisedViewer = [...fromBrain, ...direct].some(
    (row) => row.kind !== 'invited' && row.raised && row.role === 'viewer',
  );
  const ManageLink = use(ManagePeopleLinkContext);
  const manageLink =
    ManageLink === null ? null : <ManageLink onOpen={() => model.setOpen(false)} />;
  const note =
    raisedViewer && workspaceName !== null ? (
      <ViewerHasNoEffectNote workspaceName={workspaceName} marked className="pt-2" />
    ) : null;
  return (
    <div className="flex flex-col gap-5">
      {model.access.data?.otherGrants?.length ? (
        <p className="text-1sm text-muted-foreground">{t(unknownSharingGuidance())}</p>
      ) : null}
      {fromBrain.length > 0 ? (
        <div className="flex flex-col">
          <SectionLabel action={model.workspaceKind === 'team' ? manageLink : null}>
            <Trans>From the brain</Trans>
          </SectionLabel>
          {fromBrain.map((row) => (
            <AccessRow key={rowKey(row)} row={row} model={model} onRemove={onRemove} />
          ))}
          {direct.length === 0 ? note : null}
        </div>
      ) : null}
      {direct.length > 0 ? (
        <div className="flex flex-col">
          <SectionLabel>
            <Trans>Shared directly</Trans>
          </SectionLabel>
          {direct.map((row) => (
            <AccessRow key={rowKey(row)} row={row} model={model} onRemove={onRemove} />
          ))}
          {note}
        </div>
      ) : null}
    </div>
  );
}

function AccessRow({
  row,
  model,
  onRemove,
}: {
  row: ShareRow;
  model: ShareDocumentModel;
  onRemove: (row: RemovableShareRow) => void;
}) {
  const roleLabel = useBrainRoleLabel();
  const notEmailedLinks = use(NotEmailedLinksContext);
  const notEmailedLink = row.kind === 'invited' ? notEmailedLinks.get(row.invitationId) : undefined;
  const isSelf = row.kind !== 'invited' && row.userId === model.selfId;
  const tag =
    row.kind === 'invited' ? (
      <Badge variant="gray" className="text-2xs">
        <Trans>Invited</Trans>
      </Badge>
    ) : isSelf ? (
      <Badge variant="gray" className="text-2xs">
        <Trans>You</Trans>
      </Badge>
    ) : row.kind === 'added' && row.recipient === 'guest' ? (
      <Badge variant="gray" className="text-2xs">
        <Trans>Guest</Trans>
      </Badge>
    ) : null;
  const detail = row.kind !== 'invited' ? row.email : null;
  const person = (
    <PersonRow
      avatar={
        row.kind === 'invited' ? (
          <PendingPersonAvatar email={row.email} />
        ) : (
          <PersonRowAvatar
            seed={row.email ?? row.userId}
            name={row.name}
            image={directoryImage(model.members, row.userId)}
          />
        )
      }
      name={rowLabel(row)}
      tag={tag}
      detail={detail}
      trailing={
        row.kind === 'inherited' ? (
          <span className="flex shrink-0 items-center gap-2 text-1sm text-muted-foreground">
            {row.raised && model.workspaceEdits && model.workspaceName !== null ? (
              <RaisedMark workspaceName={model.workspaceName} />
            ) : null}
            {roleLabel(shownRole(row.role, row.raised))}
          </span>
        ) : (
          <ViewerMenu row={row} model={model} onRemove={onRemove} />
        )
      }
    />
  );
  if (row.kind !== 'invited' || notEmailedLink === undefined) return person;
  return (
    <div className="flex flex-col">
      {person}
      <NotEmailedInvitation email={row.email} delivery={notEmailedLink} />
    </div>
  );
}

function NotEmailedInvitation({
  email,
  delivery,
}: {
  email: string;
  delivery: InvitationLinkNeeded;
}) {
  const { t } = useLingui();
  return (
    <div className="flex flex-col items-start gap-1.5 ps-10 pb-2">
      <p className="text-1sm text-muted-foreground">
        {t(invitationLinkMessage('created', delivery))}
      </p>
      {delivery.invitationUrl ? (
        <InvitationLinkCopyButton email={email} invitationUrl={delivery.invitationUrl} />
      ) : null}
    </div>
  );
}

function ViewerMenu({
  row,
  model,
  onRemove,
}: {
  row: RemovableShareRow;
  model: ShareDocumentModel;
  onRemove: (row: RemovableShareRow) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const label = rowLabel(row);
  const raised = row.kind === 'added' && row.raised;
  const roleUnknown = row.role === null;
  const workspace = raised && !roleUnknown && model.workspaceEdits ? model.workspaceName : null;
  function triggerLabel() {
    if (workspace !== null)
      return t({
        message: `${label}: Editor. Everyone in ${workspace} can edit this brain.`,
        context: 'access role',
      });
    if (raised) return t({ message: `${label}: Editor`, context: 'access role' });
    if (roleUnknown) return t`Actions for ${label}`;
    return t({ message: `${label}: Viewer`, context: 'access role' });
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0 normal-case"
            aria-label={triggerLabel()}
            data-share-access-row={rowKey(row)}
          />
        }
      >
        {workspace === null ? null : <RaisedMark workspaceName={workspace} />}
        {raised ? roleLabel('editor') : roleUnknown ? null : roleLabel('viewer')}
        <ChevronDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={workspace === null ? 'w-44' : 'w-64'}
        aria-label={label}
      >
        {roleUnknown ? null : (
          <>
            <DropdownMenuRadioGroup value="viewer">
              <DropdownMenuRadioItem value="viewer" closeOnClick disabled={raised}>
                {roleLabel('viewer')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem variant="destructive" onClick={() => onRemove(row)}>
          {row.kind === 'invited' ? <Trans>Cancel invitation</Trans> : <Trans>Remove</Trans>}
        </DropdownMenuItem>
        {workspace === null ? null : (
          <ViewerHasNoEffectNote
            workspaceName={workspace}
            marked={false}
            className="border-t px-2 pt-2 pb-1.5"
          />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useRemovalCopy(row: RemovableShareRow, model: ShareDocumentModel) {
  const { t } = useLingui();
  if (row.kind === 'invited') {
    const email = row.email;
    return {
      title: renderLocalizedMessage(msg({ message: 'Cancel the invitation for {email}?' }), {
        email: renderEntityName(email),
      }),
      description: t`The invitation link stops working.`,
      action: t`Cancel invitation`,
      pendingAction: t`Canceling`,
      cancel: t`Keep invitation`,
      destructive: true,
      done: renderLocalizedMessage(msg({ message: 'Invitation for {email} canceled' }), {
        email: renderEntityName(email),
      }),
      tryAgain: t`Couldn't cancel the invitation for ${email}. Try again.`,
    };
  }
  const name = row.name;
  const label = rowLabel(row);
  const tryAgain = t`Couldn't remove ${name}. Try again.`;
  if (row.recipient === 'member' && model.generalAccess === 'workspace') {
    const workspace = model.workspaceName;
    return {
      title: renderLocalizedMessage(msg({ message: 'Remove {name}?' }), {
        name: renderEntityName(name),
      }),
      description:
        workspace === null
          ? renderLocalizedMessage(
              msg({
                message: '{name} can still open this page, because everyone in the workspace can.',
              }),
              { name: renderEntityName(name) },
            )
          : renderLocalizedMessage(
              msg({
                message: '{name} can still open this page, because everyone in {workspace} can.',
              }),
              { name: renderEntityName(name), workspace: renderEntityName(workspace) },
            ),
      action: t`Remove`,
      pendingAction: t`Removing`,
      destructive: false,
      done:
        workspace === null
          ? renderLocalizedMessage(
              msg({
                message:
                  'Removed {name}. They can still open this page, because everyone in the workspace can.',
              }),
              { name: renderEntityName(name) },
            )
          : renderLocalizedMessage(
              msg({
                message:
                  'Removed {name}. They can still open this page, because everyone in {workspace} can.',
              }),
              { name: renderEntityName(name), workspace: renderEntityName(workspace) },
            ),
      tryAgain,
    };
  }
  if (row.sourceUnrecognized || model.access.data?.otherGrants?.length)
    return {
      title: renderLocalizedMessage(msg({ message: "Remove {name}'s access to this page?" }), {
        name: renderEntityName(name),
      }),
      description: renderLocalizedMessage(
        msg({
          message:
            "{name} may still be able to open this page through access this version of OpenKnowledge doesn't recognize.",
        }),
        { name: renderEntityName(name) },
      ),
      action: t`Remove access`,
      pendingAction: t`Removing`,
      destructive: true,
      done: renderLocalizedMessage(
        msg({
          message: "Removed {name}'s direct access. They may still be able to open this page.",
        }),
        { name: renderEntityName(name) },
      ),
      tryAgain,
    };
  return {
    title: renderLocalizedMessage(msg({ message: "Remove {name}'s access to this page?" }), {
      name: renderEntityName(name),
    }),
    description: renderLocalizedMessage(
      model.generalAccess === 'unrecognized'
        ? msg({
            message:
              "{name} may still be able to open this page, depending on its Workspace access, which this version of OpenKnowledge doesn't recognize.",
          })
        : msg({ message: "{name} won't be able to open this page." }),
      {
        name: renderEntityName(name),
      },
    ),
    action: t`Remove access`,
    pendingAction: t`Removing`,
    destructive: true,
    done: renderLocalizedMessage(msg({ message: 'Removed {label}' }), {
      label: renderEntityName(label),
    }),
    tryAgain,
  };
}

function AccessRemoval({
  row,
  model,
  close,
  onPendingChange,
}: {
  row: RemovableShareRow;
  model: ShareDocumentModel;
  close: () => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const failureMessage = useFailureMessage();
  const { done, tryAgain, ...copy } = useRemovalCopy(row, model);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShareActionFailure | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  const { t } = useLingui();
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  const confirm = async () => {
    const target = model.target;
    if (target === null || pending) return;
    setPending(true);
    onPendingChange(true);
    setFailure(null);
    const removal =
      row.kind === 'invited'
        ? revokeInvitation(target, row.invitationId)
        : removeViewer(target, row.userId, row.grantEtag);
    await removal.then(
      () => {
        toast.show({ title: done, tone: 'success' });
        close();
      },
      (error: unknown) => setFailure(shareFailureOf(error)),
    );
    setPending(false);
    onPendingChange(false);
  };
  return (
    <div className="contents" data-share-confirmation="">
      <DialogHeader className="pe-8">
        <DialogTitle className="leading-snug wrap-anywhere">{copy.title}</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription id={descriptionId}>{copy.description}</DialogDescription>
        <ConfirmationStatus pending={pending} label={copy.pendingAction} />
        <ConfirmationFailure
          failure={
            failure === null
              ? null
              : failure.kind === 'changed'
                ? t`Who has access changed. Check the list and try again.`
                : failureMessage(failure, tryAgain)
          }
        />
      </DialogBody>
      <DialogFooter>
        <Button
          ref={cancelRef}
          type="button"
          variant="outline"
          disabled={pending}
          aria-describedby={descriptionId}
          onClick={close}
        >
          {'cancel' in copy ? copy.cancel : t`Cancel`}
        </Button>
        <ConfirmationAction
          available={failure?.kind !== 'changed'}
          pending={pending}
          label={copy.action}
          pendingLabel={copy.pendingAction}
          variant={copy.destructive ? 'destructive' : 'default'}
          onConfirm={() => void confirm()}
        />
      </DialogFooter>
    </div>
  );
}

function GeneralAccessRow({
  loading = false,
  audience,
  busy = false,
  title,
  trailing,
}: {
  loading?: boolean;
  audience: ShareAudience | null;
  busy?: boolean;
  title: ReactNode;
  trailing: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-3 py-1" data-testid="share-general-access">
      {loading ? (
        <div className="contents" role="status" aria-busy="true">
          <span className="sr-only">
            <Trans>Loading</Trans>
          </span>
          <Skeleton className="size-7 shrink-0" />
          <Skeleton className="h-4 w-40" />
        </div>
      ) : (
        <>
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            {busy ? (
              <Spinner aria-hidden="true" className="size-3.5" />
            ) : audience === null ? (
              <CircleHelp aria-hidden="true" className="size-3.5" />
            ) : (
              <ShareAudienceIcon audience={audience} />
            )}
          </span>
          <span className="flex min-w-0 flex-1 items-center">{title}</span>
          {trailing === null ? null : (
            <span className="shrink-0 text-1sm text-muted-foreground">{trailing}</span>
          )}
        </>
      )}
    </div>
  );
}

function GeneralAccessSection({
  model,
  docTitle,
}: {
  model: ShareDocumentModel;
  docTitle: string;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const workspace = model.workspaceName;
  const ManageLink = use(ManagePeopleLinkContext);
  if (
    model.generalAccessState !== 'loading' &&
    !model.teamBrain &&
    model.generalAccess === null &&
    model.access.isError
  )
    return null;
  return (
    <section className="flex flex-col" aria-labelledby={headingId}>
      <SectionLabel
        id={headingId}
        action={
          model.teamBrain && model.workspaceKind === 'team' && ManageLink !== null ? (
            <ManageLink onOpen={() => model.setOpen(false)} />
          ) : null
        }
      >
        <Trans>Workspace access</Trans>
      </SectionLabel>
      {model.teamBrain || model.generalAccessState === 'loading' ? (
        <>
          <GeneralAccessRow
            audience="workspace"
            loading={model.generalAccessState === 'loading'}
            title={
              <span className="min-w-0 max-w-full wrap-anywhere font-medium text-sm **:data-[slot=entity-name]:font-semibold">
                {workspace === null
                  ? t`Everyone in the workspace`
                  : renderLocalizedMessage(msg({ message: 'Everyone in {workspace}' }), {
                      workspace: renderEntityName(workspace),
                    })}
              </span>
            }
            trailing={
              model.workspaceKind === null ? null : model.teamCanEdit ? (
                <Trans>Can edit</Trans>
              ) : (
                <Trans>Can view</Trans>
              )
            }
          />
          {model.generalAccessState === 'visible' && model.generalAccess === 'unrecognized' ? (
            <p
              className="ps-10 text-1sm text-muted-foreground"
              data-testid="share-general-access-note"
            >
              {t(unknownTeamGeneralAccessGuidance())}
            </p>
          ) : null}
        </>
      ) : (
        <FileGeneralAccess model={model} docTitle={docTitle} />
      )}
    </section>
  );
}

function FileGeneralAccess({ model, docTitle }: { model: ShareDocumentModel; docTitle: string }) {
  const { t } = useLingui();
  const failureMessage = useFailureMessage();
  const noteId = useId();
  const [pending, setPending] = useState<GeneralAccess | null>(null);
  const workspace = model.workspaceName;
  const shown = pending ?? model.generalAccess;
  const labels: Record<GeneralAccess, string> = {
    workspace: workspace === null ? t`Everyone in the workspace` : t`Everyone in ${workspace}`,
    restricted: t`Only people with access`,
  };

  const change = async (next: GeneralAccess) => {
    const target = model.target;
    if (
      target === null ||
      pending !== null ||
      next === model.generalAccess ||
      model.access.data === undefined
    )
      return;
    setPending(next);
    await setGeneralAccess(target, next, model.access.data.generalAccessEtag).then(
      () =>
        toast.show({
          title:
            next === 'restricted'
              ? renderLocalizedMessage(
                  msg({ message: 'Only people with access can open {docTitle}' }),
                  { docTitle: renderEntityName(docTitle) },
                )
              : workspace === null
                ? renderLocalizedMessage(
                    msg({ message: 'Everyone in the workspace can open {docTitle}' }),
                    { docTitle: renderEntityName(docTitle) },
                  )
                : renderLocalizedMessage(
                    msg({ message: 'Everyone in {workspace} can open {docTitle}' }),
                    {
                      workspace: renderEntityName(workspace),
                      docTitle: renderEntityName(docTitle),
                    },
                  ),
          tone: 'success',
        }),
      (failure: unknown) =>
        toast.show({
          title: failureMessage(
            shareFailureOf(failure),
            t`Couldn't change who can open ${docTitle}. Try again.`,
          ),
          tone: 'error',
        }),
    );
    setPending(null);
  };

  if (shown === null)
    return <GeneralAccessRow audience="project" title={null} trailing={null} loading />;

  const unrecognized = shown === 'unrecognized';
  const current = unrecognized ? t`Unknown setting` : labels[shown];
  return (
    <>
      <GeneralAccessRow
        audience={unrecognized ? null : shown === 'workspace' ? 'workspace' : 'project'}
        busy={pending !== null}
        title={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ms-1.5 h-auto pointer-coarse:min-h-9 max-w-full whitespace-normal border-0 px-1.5 py-1 text-start text-sm text-foreground normal-case aria-disabled:pointer-events-none aria-disabled:opacity-50"
                  aria-label={t`Workspace access: ${current}`}
                  aria-describedby={unrecognized ? noteId : undefined}
                  aria-busy={pending !== null || undefined}
                  aria-disabled={pending !== null || model.target === null || undefined}
                  data-testid="share-general-access-menu"
                />
              }
            >
              <span className="min-w-0 wrap-anywhere">{current}</span>
              <ChevronDown aria-hidden="true" className="text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="max-w-[min(20rem,var(--available-width))] min-w-56"
              aria-label={t`Workspace access`}
            >
              <DropdownMenuRadioGroup
                value={unrecognized ? null : shown}
                onValueChange={(value) => {
                  if (value === 'workspace' || value === 'restricted') void change(value);
                }}
              >
                {(['workspace', 'restricted'] as const).map((option) => (
                  <DropdownMenuRadioItem key={option} value={option} closeOnClick className="gap-2">
                    <span className="flex text-muted-foreground">
                      <ShareAudienceIcon
                        audience={option === 'workspace' ? 'workspace' : 'project'}
                      />
                    </span>
                    <span className="min-w-0 wrap-anywhere">{labels[option]}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        }
        trailing={shown === 'workspace' ? <Trans>Can view</Trans> : null}
      />
      {unrecognized ? (
        <p id={noteId} className="ps-10 text-1sm text-muted-foreground">
          {t(unknownGeneralAccessGuidance())}
        </p>
      ) : null}
    </>
  );
}

function AllPeopleView({
  rows,
  model,
  onBack,
  search,
  onSearchChange,
  searchRef,
  onRemove,
}: {
  rows: readonly ShareRow[];
  model: ShareDocumentModel;
  onBack: () => void;
  search: string;
  onSearchChange: (search: string) => void;
  searchRef: Ref<HTMLInputElement>;
  onRemove: (row: RemovableShareRow) => void;
}) {
  const { t } = useLingui();
  const needle = search.trim().toLowerCase();
  const shown = rows.filter((row) => rowMatches(row, needle));
  return (
    <>
      <DialogHeader className="flex-row items-center gap-1 pe-8">
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t`Back`} onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <DialogTitle className="truncate">
          <Trans>People with access</Trans>
        </DialogTitle>
      </DialogHeader>
      <InputGroup className="shrink-0">
        <InputGroupAddon>
          <SearchIcon aria-hidden="true" />
        </InputGroupAddon>
        <InputGroupInput
          ref={searchRef}
          data-bug-report-draft=""
          value={search}
          aria-label={t`Search people`}
          placeholder={t`Search people`}
          onChange={(event) => onSearchChange(event.target.value)}
        />
      </InputGroup>
      <DialogBody className="flex flex-col">
        {model.access.isError || model.invitations.isError || model.brainRolesState === 'failed' ? (
          <LoadFailedNote model={model} />
        ) : null}
        <AccessRows rows={shown} model={model} onRemove={onRemove} />
        {shown.length === 0 ? (
          <p className="py-4 text-center text-1sm text-muted-foreground">
            <Trans>No one matches</Trans>
          </p>
        ) : null}
      </DialogBody>
    </>
  );
}
