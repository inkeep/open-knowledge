import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import {
  type BrainAudience,
  type BrainTransferRefusal,
  BrainTransferRefusalSchema,
  type CloudBrain,
  classifyPublicApiError,
  REASON,
} from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Building2, Lock } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  ConfirmationAction,
  ConfirmationCancel,
  ConfirmationFailure,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { EntityName, renderEntityName } from '@/components/entity-name';
import {
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { Field, FieldControl, FieldError, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import {
  BrainActionError,
  type BrainTransferInput,
  brainActionOptions,
  brainTransfer,
} from '@/lib/data/brain-actions';
import { isBrainTransferTarget, workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainTransferPreviewReadOptions,
  workspaceListReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { messageContent, namedMessage, type ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { spacesAsHyphensRef } from '@/settings/kit/spaces-into-hyphens';
import { workspaceAccessOf } from '@/settings/sections/billing-view';
import {
  type TransferAlias,
  type TransferDestination,
  type TransferPreview,
  type TransferRow,
  takenAlias,
  todayTransferAudience,
  transferAudienceFor,
  transferDestinationView,
  transferLosesAccess,
  transferRowLoses,
  transferRows,
  understoodTransferPreview,
} from './brain-transfer-state';
import { unreadableBrainAccess, unrecognizedBrainAudience } from './unreadable-brain-access';

export interface BrainTransferDialogProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly brain: CloudBrain;
  readonly transferred: (target: { readonly workspace: string; readonly brain: string }) => void;
  readonly gone: () => void;
  readonly peopleLink: ReactElement | null;
}

function transferRefusalOf(error: unknown): BrainTransferRefusal | undefined {
  if (!(error instanceof BrainActionError) || error.failure.kind !== 'declined') return undefined;
  return BrainTransferRefusalSchema.safeParse(error.failure.refusal).data;
}

function useTransferFailure() {
  const { t } = useLingui();
  const changed = t`Who can open this brain just changed. Check who keeps access and transfer again.`;
  const unavailable = (workspaceName: string) =>
    namedMessage(
      msg({ message: '{workspaceName} is no longer available. Pick another workspace.' }),
      { workspaceName },
    );
  const unknownOutcome = (error: unknown): ProseMessage | null => {
    if (!(error instanceof BrainActionError)) return null;
    switch (error.failure.kind) {
      case 'unconfirmed':
        return t`The brain couldn't be transferred. Reload the page to check that it's still available.`;
      case 'unanswered':
        return t`It isn't clear whether the brain was transferred. Reload the page to check.`;
      case 'superseded':
      case 'hidden':
      case 'misaddressed':
      case 'refused':
      case 'busy':
      case 'outdated':
      case 'declined':
      case 'failed':
        return null;
    }
  };
  const refusalMessage = (
    refusal: BrainTransferRefusal,
    workspaceName: string,
    readOnlySource: string | undefined,
  ): ProseMessage | null => {
    switch (refusal.reason) {
      case 'alias_taken':
        return null;
      case 'preview_changed':
        return changed;
      case 'plan_limit':
        return namedMessage(msg({ message: "{workspaceName} is at its plan's brain limit." }), {
          workspaceName,
        });
      case 'workspace_read_only':
        return readOnlySource === undefined
          ? namedMessage(
              msg({ message: '{workspaceName} is read-only until a workspace owner subscribes.' }),
              { workspaceName },
            )
          : namedMessage(
              msg({
                message:
                  "{readOnlySource} is read-only until a workspace owner subscribes, so this brain can't be transferred out of it.",
              }),
              { readOnlySource },
            );
      case 'same_workspace':
        return namedMessage(msg({ message: 'This brain is already in {workspaceName}.' }), {
          workspaceName,
        });
      case REASON.brain_access_blocked:
        return t`This brain can't be transferred until we fix a problem with its access.`;
    }
  };
  const message = (
    error: unknown,
    workspaceName: string,
    readOnlySource: string | undefined,
  ): ProseMessage | null => {
    if (!(error instanceof BrainActionError))
      return t`The brain couldn't be transferred. Try again.`;
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
        return null;
      case 'misaddressed':
        return unavailable(workspaceName);
      case 'unconfirmed':
      case 'unanswered':
        return unknownOutcome(error);
      case 'refused':
        return namedMessage(msg({ message: "You can't transfer this brain to {workspaceName}." }), {
          workspaceName,
        });
      case 'outdated':
        return changed;
      case 'declined': {
        const refusal = transferRefusalOf(error);
        return refusal === undefined
          ? t`The brain couldn't be transferred. Try again.`
          : refusalMessage(refusal, workspaceName, readOnlySource);
      }
      case 'busy':
      case 'failed':
        return t`The brain couldn't be transferred. Try again.`;
    }
  };
  const previewProblem = (error: unknown, workspaceName: string): ProseMessage | null => {
    const failure = classifyPublicApiError(error);
    if (failure.source !== 'api') return null;
    switch (failure.code) {
      case 'NOT_FOUND':
        return unavailable(workspaceName);
      case 'FORBIDDEN':
        return namedMessage(msg({ message: "You can't transfer this brain to {workspaceName}." }), {
          workspaceName,
        });
      case 'CONFLICT':
        return namedMessage(msg({ message: 'This brain is already in {workspaceName}.' }), {
          workspaceName,
        });
      default:
        return null;
    }
  };
  return { message, unknownOutcome, unavailable, previewProblem };
}

function ReadProblem({
  message,
  retry,
}: {
  readonly message: ProseMessage;
  readonly retry: (() => void) | null;
}) {
  return (
    <div role="alert" className="flex items-center justify-between gap-3 text-sm text-destructive">
      <span>{messageContent(message)}</span>
      {retry === null ? null : (
        <Button type="button" variant="outline-mono" size="sm" onClick={retry}>
          <Trans>Try again</Trans>
        </Button>
      )}
    </div>
  );
}

function Loading() {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <Spinner aria-hidden="true" className="size-4" />
      <Trans>Loading</Trans>
    </p>
  );
}

export function BrainTransferDialog({
  host,
  scope,
  brain,
  transferred,
  gone,
  peopleLink,
}: BrainTransferDialogProps) {
  const { t } = useLingui();
  const workspaces = useQuery(workspaceListReadOptions(host, scope));
  const others = (workspaces.data?.items ?? []).filter(
    (workspace) => workspace.id !== scope.workspaceId,
  );
  const targets = others.filter((workspace) => isBrainTransferTarget(workspace, scope.workspaceId));
  const todayAudience = todayTransferAudience(brain.audience);
  const [destination, setDestination] = useState<TransferDestination>({ kind: 'none' });
  const [audience, setAudience] = useState<BrainAudience>(
    todayAudience === 'unknown' ? 'restricted' : todayAudience,
  );
  const [alias, setAlias] = useState<TransferAlias>({ kind: 'current' });
  const aliasInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (alias.kind === 'taken') aliasInput.current?.focus();
  }, [alias]);
  const transferFailure = useTransferFailure();
  const view = transferDestinationView(destination, targets);
  const target =
    view.kind === 'available' ? view.workspace : view.kind === 'held' ? view.workspace : null;
  const afterAudience = target === null ? audience : transferAudienceFor(target, audience);
  const preview = useQuery(
    brainTransferPreviewReadOptions(
      host,
      scope,
      view.kind === 'available'
        ? { workspaceId: view.workspace.id, audience: afterAudience }
        : null,
    ),
  );
  const transfer = useMutation({
    ...brainActionOptions(host, brainTransfer, scope),
    onError: (error, input) => {
      if (!(error instanceof BrainActionError)) return;
      switch (error.failure.kind) {
        case 'hidden':
          toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
          gone();
          return;
        case 'misaddressed':
        case 'refused':
          void workspaces.refetch();
          return;
        case 'outdated':
          void preview.refetch();
          return;
        case 'declined': {
          const refusal = transferRefusalOf(error);
          if (refusal === undefined) return;
          if (refusal.reason === 'preview_changed') void preview.refetch();
          if (refusal.reason === 'workspace_read_only') void workspaces.refetch();
          if (refusal.reason === 'alias_taken')
            setAlias(takenAlias(input.alias ?? brain.alias, brain.alias));
          return;
        }
        case 'superseded':
        case 'busy':
        case 'failed':
        case 'unconfirmed':
        case 'unanswered':
          return;
        default:
          return error.failure satisfies never;
      }
    },
  });

  if (destination.kind === 'none' && view.kind === 'available')
    setDestination({ kind: 'pinned', workspace: view.workspace });

  const brainName = brain.name;
  const title = renderLocalizedMessage(msg({ message: 'Transfer {brainName}?' }), {
    brainName: renderEntityName(brainName),
  });
  if (workspaces.data === undefined)
    return (
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
        </AlertDialogHeader>
        {workspaces.isError ? (
          <ReadProblem
            message={t`Couldn't load your workspaces.`}
            retry={() => void workspaces.refetch()}
          />
        ) : (
          <Loading />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    );

  const unknownOutcome = transfer.isError ? transferFailure.unknownOutcome(transfer.error) : null;
  const lostName = view.kind === 'nowhere' ? (view.lost?.name ?? '') : '';
  if (view.kind === 'nowhere')
    return (
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>
            {view.lost === null || unknownOutcome !== null ? null : (
              <>
                <span>
                  {renderLocalizedMessage(
                    msg({ message: '{lostName} can no longer take this brain.' }),
                    { lostName: renderEntityName(lostName) },
                  )}
                </span>{' '}
              </>
            )}
            <span>
              {others.length === 0 ? (
                <Trans>There's no other workspace to transfer it to.</Trans>
              ) : (
                <Trans>
                  You can't create brains in any other workspace. Ask an admin of the workspace you
                  want to transfer it to.
                </Trans>
              )}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ConfirmationFailure failure={unknownOutcome} />
        <AlertDialogFooter>
          <AlertDialogCancel>
            <Trans>Close</Trans>
          </AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    );

  const workspace = view.workspace;
  const held = view.kind === 'held';
  const targetName = workspace.name;
  const previewTerminal = preview.isError
    ? transferFailure.previewProblem(preview.error, targetName)
    : null;
  const source = workspaces.data.items.find((entry) => entry.id === scope.workspaceId);
  const sourceName = source?.name ?? '';
  const pending = transfer.isPending;
  const failure = transfer.isError
    ? transferFailure.message(
        transfer.error,
        targetName,
        source !== undefined && workspaceAccessOf(source).state === 'read_only'
          ? source.name
          : undefined,
      )
    : held
      ? transferFailure.unavailable(targetName)
      : null;
  const understood =
    held || !preview.isSuccess ? undefined : understoodTransferPreview(preview.data);
  const ready = understood ?? undefined;
  const previewProblem = preview.isError || understood === null;
  const loses = ready !== undefined && transferLosesAccess(ready);
  const aliasValue = alias.kind === 'current' ? undefined : alias.value;
  const request = (read: TransferPreview): BrainTransferInput => ({
    targetWorkspaceId: read.workspaceId,
    ...(aliasValue === undefined ? {} : { alias: aliasValue }),
    audience: read.audience,
    preview: read.preview,
  });
  const startTransfer = () => {
    if (ready === undefined || preview.isFetching || pending) return;
    const sent = request(ready);
    transfer.mutate(sent, {
      onSuccess: () => {
        toast.show({
          title: renderLocalizedMessage(
            msg({ message: '{brainName} transferred to {targetName}.' }),
            {
              brainName: renderEntityName(brainName),
              targetName: renderEntityName(targetName),
            },
          ),
          tone: 'success',
        });
        transferred({ workspace: workspace.alias, brain: sent.alias ?? brain.alias });
      },
    });
  };
  const transferringLabel = t`Transferring`;
  const takenSlug = alias.kind === 'taken' ? alias.taken : null;
  const audienceChoices = {
    team: { value: 'team', label: t`Everyone in ${targetName}`, icon: Building2 },
    restricted: { value: 'restricted', label: t`Only people added`, icon: Lock },
  } as const;
  const audienceItems = Object.values(audienceChoices);
  const selectedAudience = audienceChoices[afterAudience];
  const todayAudienceLabel = {
    team: t`Everyone in ${sourceName}`,
    restricted: t`Only people added`,
    unknown: t`Unknown`,
  }[todayAudience];
  return (
    <AlertDialogContent size="4xl">
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>
          <Trans>
            Its pages, files and published site move with it. The brain's URL changes to include the
            new workspace. Links to its old URL stop working.
          </Trans>
        </AlertDialogDescription>
      </AlertDialogHeader>
      <ConfirmationStatus pending={pending} label={transferringLabel} />
      <form
        className="flex min-h-0 flex-col gap-6"
        aria-busy={pending}
        onSubmit={(event) => {
          event.preventDefault();
          startTransfer();
        }}
      >
        <AlertDialogBody>
          <div className="flex flex-col gap-4">
            <div className="overflow-hidden rounded-lg border">
              <table className="w-full table-fixed text-sm">
                <thead>
                  <tr className="border-b">
                    <td className="w-[42%] px-4 py-2.5" />
                    <th
                      scope="col"
                      className="w-[24%] px-4 py-2.5 text-start font-normal text-muted-foreground"
                    >
                      <Trans>Today</Trans>
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-2.5 text-start font-normal text-muted-foreground"
                    >
                      <Trans>After the transfer</Trans>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-b">
                    <th scope="row" className="px-4 py-3 text-start font-medium">
                      <Trans>Workspace</Trans>
                    </th>
                    <td className="truncate px-4 py-3 text-muted-foreground">{sourceName}</td>
                    <td className="px-4 py-2.5">
                      <Select<string>
                        value={workspace.id}
                        onValueChange={(next) => {
                          const picked = targets.find((entry) => entry.id === next);
                          if (picked === undefined) return;
                          setDestination({ kind: 'pinned', workspace: picked });
                          setAlias({ kind: 'current' });
                          transfer.reset();
                        }}
                        disabled={pending}
                      >
                        <SelectTrigger aria-label={t`Workspace after the transfer`}>
                          <SelectValue>{targetName}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {targets.map((entry) => (
                            <SelectItem key={entry.id} value={entry.id}>
                              {entry.name}
                            </SelectItem>
                          ))}
                          {held ? (
                            <SelectItem value={workspace.id} disabled>
                              {workspace.name}
                            </SelectItem>
                          ) : null}
                        </SelectContent>
                      </Select>
                    </td>
                  </tr>
                  <tr>
                    <th scope="row" className="px-4 py-3 text-start font-medium">
                      <Trans>Workspace access</Trans>
                    </th>
                    <td className="truncate px-4 py-3 text-muted-foreground">
                      {todayAudienceLabel}
                    </td>
                    <td className="px-4 py-2.5">
                      {workspace.kind !== 'team' ? (
                        <span className="flex min-w-0 items-center gap-2 px-2.5">
                          <Lock aria-hidden="true" className="size-4 text-muted-foreground" />
                          <span className="truncate">{selectedAudience.label}</span>
                        </span>
                      ) : (
                        <Select
                          items={audienceItems}
                          value={afterAudience}
                          onValueChange={(next) => {
                            if (next === null) return;
                            setAudience(next);
                            transfer.reset();
                          }}
                          disabled={pending}
                        >
                          <SelectTrigger aria-label={t`Workspace access after the transfer`}>
                            <SelectValue>
                              <span className="flex min-w-0 items-center gap-2">
                                <selectedAudience.icon
                                  aria-hidden="true"
                                  className="text-muted-foreground"
                                />
                                <span className="truncate">{selectedAudience.label}</span>
                              </span>
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            {audienceItems.map((choice) => (
                              <SelectItem key={choice.value} value={choice.value}>
                                <span className="flex items-center gap-2">
                                  <choice.icon
                                    aria-hidden="true"
                                    className="text-muted-foreground"
                                  />
                                  {choice.label}
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            {todayAudience === 'unknown' ? (
              <p className="text-sm text-muted-foreground">{t(unrecognizedBrainAudience())}</p>
            ) : null}
            {alias.kind === 'current' ? null : (
              <Field invalid={takenSlug !== null}>
                <FieldLabel>
                  {renderLocalizedMessage(msg({ message: 'Slug in {targetName}' }), {
                    targetName: renderEntityName(targetName),
                  })}
                </FieldLabel>
                <FieldControl
                  ref={spacesAsHyphensRef(aliasInput)}
                  value={alias.value}
                  onValueChange={(next) => setAlias({ kind: 'edited', value: next })}
                  autoComplete="off"
                  spellCheck={false}
                  readOnly={pending}
                />
                <FieldError match={takenSlug !== null}>
                  {renderLocalizedMessage(
                    msg({
                      message: '{targetName} already uses the slug {takenSlug}. Pick another.',
                    }),
                    { targetName: renderEntityName(targetName), takenSlug },
                  )}
                </FieldError>
              </Field>
            )}
            {held ? null : (
              <div
                aria-live="polite"
                aria-busy={ready === undefined && !previewProblem}
                className="flex flex-col gap-4"
              >
                {ready === undefined ? (
                  previewProblem ? (
                    understood === null ? (
                      <ReadProblem message={t(unreadableBrainAccess())} retry={null} />
                    ) : (
                      <ReadProblem
                        message={previewTerminal ?? t`Couldn't check who can open this brain.`}
                        retry={previewTerminal === null ? () => void preview.refetch() : null}
                      />
                    )
                  ) : (
                    <Loading />
                  )
                ) : (
                  <>
                    <WhoKeepsAccess
                      rows={transferRows(ready)}
                      names={{ brain: brainName, source: sourceName, target: targetName }}
                      afterAudience={ready.audience}
                    />
                    {loses ? (
                      <p className="text-sm text-muted-foreground">
                        {workspaceSettingsAccess(workspace).allowsAction(
                          'workspaces.invitations.create',
                        ) ? (
                          <Trans>
                            People who lose access aren't invited or re-added automatically. You can
                            add people to {renderEntityName(targetName)} after the transfer.
                          </Trans>
                        ) : (
                          <Trans>
                            People who lose access aren't invited or re-added automatically.
                          </Trans>
                        )}
                        {peopleLink === null ? null : (
                          <>
                            {' '}
                            <PeopleLink render={peopleLink} disabled={pending}>
                              <Trans>See who has access now</Trans>
                            </PeopleLink>
                          </>
                        )}
                      </p>
                    ) : null}
                  </>
                )}
              </div>
            )}
          </div>
        </AlertDialogBody>
        <ConfirmationFailure failure={failure} />
        <AlertDialogFooter className="mt-2">
          <ConfirmationCancel pending={pending}>
            <Trans>Cancel</Trans>
          </ConfirmationCancel>
          <ConfirmationAction
            type="submit"
            pending={pending}
            label={t`Transfer`}
            pendingLabel={transferringLabel}
            variant={loses ? 'destructive' : 'default'}
            available={ready !== undefined && !preview.isFetching}
          />
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  );
}

function PeopleLink({
  render,
  disabled,
  children,
}: {
  readonly render: ReactElement;
  readonly disabled: boolean;
  readonly children: ReactNode;
}) {
  return useRender({
    defaultTagName: 'a',
    render: disabled ? <span /> : render,
    props: mergeProps<'a'>(
      {
        className: disabled
          ? 'whitespace-nowrap font-medium text-foreground underline underline-offset-4 opacity-50'
          : 'whitespace-nowrap rounded-sm font-medium text-foreground underline underline-offset-4 outline-none hover:text-foreground/80 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden',
      },
      { children },
    ),
  });
}

function WhoKeepsAccess({
  rows,
  names,
  afterAudience,
}: {
  readonly rows: readonly TransferRow[];
  readonly names: { readonly brain: string; readonly source: string; readonly target: string };
  readonly afterAudience: BrainAudience;
}) {
  const titleId = useId();
  const brain = <EntityName>{names.brain}</EntityName>;
  const source = <EntityName>{names.source}</EntityName>;
  const target = <EntityName>{names.target}</EntityName>;
  const row = (kind: TransferRow): { who: ReactNode; what: ReactNode } => {
    switch (kind) {
      case 'everyone_in_target':
        return {
          who: <Trans>Everyone in {target}</Trans>,
          what: <Trans>Can open and edit it</Trans>,
        };
      case 'everyone_keeps':
        return {
          who: <Trans>Everyone who can open it today</Trans>,
          what: <Trans>Keep access. They're all in {target}</Trans>,
        };
      case 'keeps_role':
        return {
          who: (
            <Trans>
              People currently added to {brain} who are in {target}
            </Trans>
          ),
          what: <Trans>Keep their roles</Trans>,
        };
      case 'keeps_documents':
        return {
          who: (
            <Trans>
              People with files currently shared with them directly who are members of {target}, or
              Guests there who accepted an invitation to {brain}
            </Trans>
          ),
          what: <Trans>Keep access to those files</Trans>,
        };
      case 'loses_access':
        return {
          who: (
            <Trans>
              People currently added to {brain} who aren't in {target}
            </Trans>
          ),
          what: <Trans>Lose access</Trans>,
        };
      case 'loses_workspace_access':
        return {
          who:
            afterAudience === 'team' ? (
              <Trans>
                Everyone in {source} who isn't in {target}
              </Trans>
            ) : (
              <Trans>
                Everyone in {source} who isn't currently added to {brain}
              </Trans>
            ),
          what: <Trans>Loses access</Trans>,
        };
      case 'loses_documents':
        return {
          who: (
            <Trans>
              People with files currently shared with them directly who are neither members of{' '}
              {target} nor Guests there who accepted an invitation to {brain}
            </Trans>
          ),
          what: <Trans>Lose access to those files</Trans>,
        };
      default:
        return kind satisfies never;
    }
  };
  return (
    <section aria-labelledby={titleId} className="rounded-lg border text-sm">
      <p id={titleId} className="border-b px-4 py-2.5 font-medium">
        <Trans>Who keeps access</Trans>
      </p>
      <dl className="divide-y">
        {rows.map((kind) => {
          const { who, what } = row(kind);
          return (
            <div
              key={kind}
              className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-4 px-4 py-2.5"
            >
              <dt>{who}</dt>
              <dd className={transferRowLoses(kind) ? 'text-destructive' : 'text-muted-foreground'}>
                {what}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
