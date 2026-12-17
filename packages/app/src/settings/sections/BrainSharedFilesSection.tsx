import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type UseQueryResult, useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { FileTextIcon, MoreHorizontalIcon, UsersIcon } from 'lucide-react';
import { type FocusEvent, type ReactElement, type Ref, useId, useRef, useState } from 'react';
import { Confirmation, ConfirmationDialogContent } from '@/components/confirmation/confirmation';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import {
  type BrainDocumentShares,
  brainDocumentSharesReadOptions,
  type PersonWithSharedFiles,
  peopleWithSharedFiles,
  type SharedFile,
  stopSharingOptions,
} from '@/lib/data/brain-document-shares';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { hashFromDocPath } from '@/lib/doc-hash';
import { namedMessage } from '@/lib/named-message';
import { unknownSharingGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { shareFailureOf } from '@/lib/share/share-actions';
import { toast } from '@/lib/toast';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsPersonCell } from '@/settings/kit/settings-person-cell';
import {
  SettingsTable,
  SettingsTableHead,
  SettingsTableHeader,
  SettingsTableSkeleton,
} from '@/settings/kit/settings-table';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { SettingsSearchBlock } from '@/settings/search/settings-search';

const FILES_SHOWN_FIRST = 3;

type BrainScope = SettingsLayerScope<'project'>;

type FileLink = (hash: string) => ReactElement;

export type SharedFilesWorkspace =
  | { readonly kind: 'team'; readonly name: string }
  | { readonly kind: 'personal' };

interface SharedFilesContext {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly fileLink: FileLink;
  readonly tagsGuests: boolean;
}

interface StopRequest {
  readonly person: PersonWithSharedFiles['person'];
  readonly file: SharedFile;
  readonly trigger: () => HTMLElement | null;
}

export function BrainSharedFilesSection({
  host,
  scope,
  workspace,
  fileLink,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspace: SharedFilesWorkspace;
  readonly fileLink: FileLink;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shares = useQuery(brainDocumentSharesReadOptions(host, scope));
  const [stopping, setStopping] = useState<StopRequest | null>(null);
  const pending = useIsMutating({ mutationKey: stopSharingOptions(host, scope).mutationKey }) > 0;
  const hasOtherGrants = shares.data?.items.some((share) => share.kind === 'unknown');
  const people = shares.isSuccess ? peopleWithSharedFiles(shares.data.items) : null;
  const heading = <Trans>Shared files</Trans>;
  const context = { host, scope, fileLink, tagsGuests: workspace.kind === 'team' };
  const focusedChild = useRef<Element | null>(null);
  const focusHeadingOnRemoval = {
    onFocusCapture(event: FocusEvent<HTMLElement>) {
      focusedChild.current = event.target;
    },
    ref(content: HTMLElement | null) {
      if (content === null) return;
      return () => {
        if (focusedChild.current === document.activeElement) headingRef.current?.focus();
      };
    },
  };
  const returnFocus = (request: StopRequest) => {
    const trigger = request.trigger();
    return trigger?.isConnected === true ? trigger : headingRef.current;
  };
  return (
    <SettingsSearchBlock entry="brainPeople.sharedFiles">
      <section aria-labelledby={headingId} className="flex flex-col gap-4">
        <header className="flex flex-col gap-1">
          <h2
            ref={headingRef}
            id={headingId}
            tabIndex={-1}
            className="text-sm font-medium text-foreground focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {heading}
          </h2>
          {workspace.kind === 'team' ? <GuestsExplanation workspaceName={workspace.name} /> : null}
        </header>
        {people === null ? (
          shares.isError ? (
            <div
              {...focusHeadingOnRemoval}
              role="alert"
              className="flex items-center gap-3 text-sm text-muted-foreground"
            >
              <Trans>Couldn't load the shared files.</Trans>
              <Button variant="outline" size="sm" onClick={() => void shares.refetch()}>
                <Trans>Try again</Trans>
              </Button>
            </div>
          ) : (
            <div aria-busy="true">
              <span className="sr-only">
                <Trans>Loading</Trans>
              </span>
              <SettingsTableSkeleton avatars />
            </div>
          )
        ) : people.length === 0 && !hasOtherGrants ? (
          <SettingsEmpty
            icon={UsersIcon}
            title={<Trans>No shared files yet</Trans>}
            description={<Trans>Open a file and choose Share.</Trans>}
          />
        ) : (
          <SettingsTable caption={heading} className="table-fixed">
            <SettingsTableHeader>
              <SettingsTableHead className="w-[43%]">
                <Trans>Name</Trans>
              </SettingsTableHead>
              <SettingsTableHead>
                <Trans>Files</Trans>
              </SettingsTableHead>
            </SettingsTableHeader>
            <TableBody {...focusHeadingOnRemoval}>
              {hasOtherGrants ? (
                <TableRow>
                  <TableCell colSpan={2}>{t(unknownSharingGuidance())}</TableCell>
                </TableRow>
              ) : null}
              {people.map((entry) => (
                <PersonSharedFiles
                  key={entry.person.user.id}
                  context={context}
                  entry={entry}
                  stop={setStopping}
                />
              ))}
            </TableBody>
          </SettingsTable>
        )}
        <Confirmation
          open={stopping !== null}
          pending={pending}
          onOpenChange={(next) => {
            if (!next) setStopping(null);
          }}
        >
          {stopping === null ? null : (
            <StopSharingDialog
              context={context}
              shares={shares}
              hasOtherGrants={hasOtherGrants === true}
              person={stopping.person}
              file={stopping.file}
              finalFocus={() => returnFocus(stopping)}
              closed={() => setStopping(null)}
            />
          )}
        </Confirmation>
      </section>
    </SettingsSearchBlock>
  );
}

function GuestsExplanation({ workspaceName: name }: { readonly workspaceName: string }) {
  const workspaceName = renderEntityName(name);
  return (
    <p className="text-sm text-muted-foreground">
      <Trans>
        Files in this brain shared directly with people. Guests are people outside {workspaceName}.
      </Trans>
    </p>
  );
}

function firstNameOf(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

function PersonSharedFiles({
  context,
  entry,
  stop,
}: {
  readonly context: SharedFilesContext;
  readonly entry: PersonWithSharedFiles;
  readonly stop: (request: StopRequest) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useBrainRoleLabel();
  const { person, files } = entry;
  const name = person.user.name;
  const [showingAll, setShowingAll] = useState(false);
  const fileMenus = useRef(new Map<string, HTMLButtonElement>());
  const focusFirstRevealed = useRef(false);
  const moreActionsLabel = (fileName: string, personName: string) =>
    t`More actions for ${fileName} shared with ${personName}`;
  const hidden = files.length - FILES_SHOWN_FIRST;
  const collapsed = !showingAll && hidden > 1;
  const shown = collapsed ? files.slice(0, FILES_SHOWN_FIRST) : files;
  const firstName = firstNameOf(person.user.name);
  return (
    <TableRow noHover>
      <TableCell className="align-top">
        <SettingsPersonCell
          avatar={
            <PersonAvatar
              seed={person.user.email ?? person.user.id}
              name={person.user.name}
              image={null}
              className="size-7"
            />
          }
          name={person.user.name}
          tag={
            context.tagsGuests && person.kind === 'guest' ? (
              <Badge variant="gray" size="sm">
                <Trans>Guest</Trans>
              </Badge>
            ) : null
          }
          detail={person.user.email ?? ''}
        />
      </TableCell>
      <TableCell className="align-top">
        <ul className="flex flex-col">
          {shown.map((file, index) => (
            <li key={file.documentId} className="flex min-h-8 items-center gap-3">
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <FileTextIcon
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span className="min-w-0 truncate">
                  <SharedFileLink
                    file={file}
                    fileLink={context.fileLink}
                    ref={
                      index === FILES_SHOWN_FIRST
                        ? (link) => {
                            if (link === null || !focusFirstRevealed.current) return;
                            focusFirstRevealed.current = false;
                            link.focus();
                          }
                        : undefined
                    }
                  />
                </span>
              </span>
              <span className="shrink-0 text-muted-foreground">
                {file.role === 'viewer' ? roleLabel('viewer') : null}
              </span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      ref={(button) => {
                        if (button) fileMenus.current.set(file.documentId, button);
                        else fileMenus.current.delete(file.documentId);
                      }}
                      variant="ghost"
                      size="icon-sm"
                      aria-label={moreActionsLabel(file.name, name)}
                    />
                  }
                >
                  <MoreHorizontalIcon aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-44">
                  <DropdownMenuGroup>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() =>
                        stop({
                          person,
                          file,
                          trigger: () => fileMenus.current.get(file.documentId) ?? null,
                        })
                      }
                    >
                      <Trans>Stop sharing with {firstName}</Trans>
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </li>
          ))}
        </ul>
        {collapsed ? (
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            aria-label={plural(hidden, {
              one: `Show # more file shared with ${name}`,
              other: `Show # more files shared with ${name}`,
            })}
            onClick={() => {
              focusFirstRevealed.current = true;
              setShowingAll(true);
            }}
          >
            {plural(hidden, { one: 'Show # more file', other: 'Show # more files' })}
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

function SharedFileLink({
  file,
  fileLink,
  ref,
}: {
  readonly file: SharedFile;
  readonly fileLink: FileLink;
  readonly ref?: Ref<HTMLAnchorElement> | undefined;
}) {
  return (
    <TextLink
      render={fileLink(hashFromDocPath(DocumentPathSchema.parse(file.path)))}
      newTab
      focusRing="inset"
      ref={ref}
      title={file.path}
    >
      {file.name}
    </TextLink>
  );
}

function StopSharingDialog({
  context,
  shares,
  hasOtherGrants,
  person,
  file,
  finalFocus,
  closed,
}: {
  readonly context: SharedFilesContext;
  readonly shares: UseQueryResult<BrainDocumentShares>;
  readonly hasOtherGrants: boolean;
  readonly person: PersonWithSharedFiles['person'];
  readonly file: SharedFile;
  readonly finalFocus: () => HTMLElement | null;
  readonly closed: () => void;
}) {
  const { t } = useLingui();
  const name = person.user.name;
  const fileName = file.name;
  const filePath = file.path;
  const stop = useMutation(stopSharingOptions(context.host, context.scope));
  const description = renderLocalizedMessage(
    hasOtherGrants
      ? msg({
          message:
            "{name} may still be able to open this file through access this version of OpenKnowledge doesn't recognize.",
        })
      : person.kind === 'guest'
        ? msg({ message: "{name} won't be able to open this file." })
        : msg({
            message: "{name} won't be able to open this file unless the brain gives them access.",
          }),
    { name: renderEntityName(name) },
  );
  const grantIsCurrent =
    shares.isSuccess &&
    shares.data.items.some(
      (share) =>
        share.kind !== 'unknown' &&
        share.user.id === person.user.id &&
        share.document.id === file.documentId &&
        share.etag === file.grantEtag,
    );
  const failure = stop.isError ? shareFailureOf(stop.error).kind : null;
  const failureMessage = () => {
    if (failure === 'changed' || (stop.isIdle && shares.isSuccess && !grantIsCurrent))
      return t`Who has access changed. Check the list and try again.`;
    if (stop.isIdle && shares.isError) return t`Couldn't load the shared files.`;
    if (failure === null) return null;
    if (failure === 'unanswered')
      return namedMessage(
        msg({
          message:
            "It isn't clear whether {fileName} is still shared with {name}. Reload the page to check.",
        }),
        { fileName, name },
      );
    return namedMessage(
      msg({ message: "Couldn't stop sharing {fileName} with {name}. Try again." }),
      { fileName, name },
    );
  };
  const confirm = () => {
    stop.mutate(
      { userId: person.user.id, documentId: file.documentId, grantEtag: file.grantEtag },
      {
        onSuccess: () => {
          toast.show({
            title: renderLocalizedMessage(
              hasOtherGrants
                ? msg({ message: "Removed {name}'s direct access to {fileName}" })
                : msg({ message: 'Stopped sharing {fileName} with {name}' }),
              { fileName: renderEntityName(fileName), name: renderEntityName(name) },
            ),
            tone: 'success',
          });
          closed();
        },
      },
    );
  };
  return (
    <ConfirmationDialogContent
      title={renderLocalizedMessage(msg({ message: 'Stop sharing {filePath} with {name}?' }), {
        filePath: renderFilePath(filePath),
        name: renderEntityName(name),
      })}
      description={description}
      action={t`Stop sharing`}
      pendingAction={t`Stopping`}
      destructive
      pending={stop.isPending}
      available={shares.fetchStatus === 'idle' && grantIsCurrent && failure !== 'changed'}
      failure={failureMessage()}
      finalFocus={finalFocus}
      onConfirm={confirm}
    />
  );
}
