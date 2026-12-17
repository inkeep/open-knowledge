import { workspaceAppBillingPath } from '@inkeep/openknowledge-core/notifications-api';
import {
  type BrainAudience,
  type MeasureId,
  type PublicApiClient,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Building2, Lock } from 'lucide-react';
import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useEffect,
  useEffectEvent,
  useId,
  useReducer,
  useRef,
  useState,
} from 'react';
import { renderEntityName } from '@/components/entity-name';
import { showFailureToast } from '@/components/failure-toast';
import { DialogFailureMessage } from '@/components/notice-message';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import {
  Field,
  FieldControl,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Spinner } from '@/components/ui/spinner';
import { TextLink } from '@/components/ui/text-link';
import { Textarea } from '@/components/ui/textarea';
import { billingOffered, type CatalogWorkspace, homeWorkspace } from '@/lib/cloud-brain-catalog';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { REASON_COPY } from '@/lib/reason-copy';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { BRAIN_NAME_RULE, brainNameIssue, descriptionIssue } from '@/settings/kit/brain-name';
import { foldLineBreaks, keepOnOneLine, submitOnEnter } from '@/settings/kit/one-line-text';
import { operationTextRule } from '@/settings/kit/operation-rule';
import {
  BrainUrlAnnouncement,
  BrainUrlPreview,
  URL_LINE_HEIGHT,
  useBrainAliasPreview,
} from './brain-url-preview';
import { type CreationHandle, startCreationAttempt } from './creation-attempt';
import { creationInFlight, NO_CREATION, transitionCreationAttempt } from './creation-attempt-state';
import type { CreationPrefill } from './creation-watch-state';
import {
  type AcceptedCreation,
  type CreateBrainFailure,
  previewBrainAlias,
  unfinishedCreationAlias,
} from './web-launcher-data';

const CREATE_DESCRIPTION_RULE = operationTextRule(publicApiContract.brains.create, 'description');

export interface AcceptedWebCreation extends AcceptedCreation {
  readonly workspace: CatalogWorkspace;
  readonly name: string;
  readonly audience: BrainAudience;
}

export function WebCreateBrainDialog({
  open,
  onOpenChange,
  api,
  workspaces,
  preferredWorkspaceId = null,
  onCreated,
  onAccepted,
  onPermissionRefused,
  onSignedOut,
  finalFocus,
  planLimitBilling,
  prefill = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api: PublicApiClient;
  workspaces: readonly CatalogWorkspace[];
  preferredWorkspaceId?: string | null;
  onCreated: (created: {
    readonly workspace: CatalogWorkspace;
    readonly alias: string;
    readonly name: string;
  }) => void;
  onAccepted?: (accepted: AcceptedWebCreation) => boolean;
  onPermissionRefused?: () => void;
  onSignedOut: () => void;
  finalFocus: RefObject<HTMLElement | null> | (() => HTMLElement | null);
  planLimitBilling?: (workspace: CatalogWorkspace) => {
    readonly remedy: string;
    readonly link: ReactNode;
  };
  prefill?: CreationPrefill | null;
}) {
  const { t } = useLingui();
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const urlId = useId();
  const brainLimitId = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [audience, setAudience] = useState<BrainAudience>('team');
  const [shownOpen, setShownOpen] = useState(false);
  if (shownOpen !== open) {
    setShownOpen(open);
    if (open && prefill !== null) {
      setName(prefill.name);
      setDescription(prefill.description);
      setAudience(prefill.audience);
    }
  }
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState(
    homeWorkspace(workspaces, preferredWorkspaceId)?.workspaceId ?? '',
  );
  const [submittedDuringCheck, setSubmittedDuringCheck] = useState<{
    readonly check: string;
    readonly description: string;
  } | null>(null);
  const [refusals, setRefusals] = useState<ReadonlyMap<string, 'forbidden' | 'unavailable'>>(
    () => new Map(),
  );
  const [attempt, dispatchAttempt] = useReducer(transitionCreationAttempt, NO_CREATION);
  const attemptRef = useRef<CreationHandle | null>(null);
  const attemptCount = useRef(0);

  useEffect(() => () => attemptRef.current?.abandon(), []);

  useEffect(() => {
    if (!open) {
      setName('');
      setDescription('');
      setAudience('team');
      setRefusals(new Map());
    }
  }, [open]);

  const close = (next: boolean) => {
    if (!next) attemptRef.current?.abandon();
    onOpenChange(next);
  };

  useEffect(() => {
    if (!workspaces.some((workspace) => workspace.workspaceId === selectedWorkspaceId))
      setSelectedWorkspaceId(homeWorkspace(workspaces, preferredWorkspaceId)?.workspaceId ?? '');
  }, [workspaces, selectedWorkspaceId, preferredWorkspaceId]);

  const inFlight = creationInFlight(attempt);
  const busy = inFlight !== null;
  const failure = attempt.kind === 'failed' ? attempt : null;
  const selectedWorkspace = workspaces.find(
    (candidate) => candidate.workspaceId === selectedWorkspaceId,
  );
  const trimmedName = name.trim();
  const nameRule = BRAIN_NAME_RULE.safeParse(name);
  const nameProblem =
    trimmedName === '' || nameRule.success ? null : nameRule.error.issues.map(brainNameIssue)[0];
  const descriptionRule = CREATE_DESCRIPTION_RULE.safeParse(description);
  const creationDescription = descriptionRule.success ? descriptionRule.data : null;
  const descriptionProblem = descriptionRule.success
    ? null
    : descriptionRule.error.issues.map(descriptionIssue)[0];
  const creationAudience: BrainAudience =
    selectedWorkspace?.kind === 'team' ? audience : 'restricted';
  const resumedAlias =
    selectedWorkspace === undefined || trimmedName === '' || nameProblem !== null
      ? null
      : unfinishedCreationAlias({
          workspace: selectedWorkspace,
          name: trimmedName,
          audience: creationAudience,
        });
  const aliasPreview = useBrainAliasPreview(
    (input, signal) => previewBrainAlias(api, input, signal),
    open && selectedWorkspace?.canCreateBrains === true ? selectedWorkspace.workspaceId : null,
    nameProblem === null ? trimmedName : '',
    resumedAlias,
    onSignedOut,
    () => onPermissionRefused?.(),
  );
  const refusal =
    selectedWorkspace === undefined ? undefined : refusals.get(selectedWorkspace.workspaceId);
  if (
    refusal === 'forbidden' &&
    selectedWorkspace !== undefined &&
    !selectedWorkspace.canCreateBrains
  )
    setRefusals((current) => {
      const next = new Map(current);
      next.delete(selectedWorkspace.workspaceId);
      return next;
    });
  const refused = refusal !== undefined;
  const blocked =
    selectedWorkspace !== undefined && (!selectedWorkspace.canCreateBrains || refused);
  const unavailable = refusal === 'unavailable';
  const atBrainLimit =
    selectedWorkspace !== undefined &&
    !selectedWorkspace.canCreateBrains &&
    selectedWorkspace.atBrainLimit
      ? selectedWorkspace
      : null;
  const refusalShown = blocked && nameProblem === null;
  const submissionStands =
    submittedDuringCheck !== null &&
    submittedDuringCheck.check === aliasPreview.check &&
    submittedDuringCheck.description === creationDescription;
  const checkedAfterSubmit =
    submissionStands && aliasPreview.preview.status === 'ready' ? aliasPreview.preview.alias : null;
  if (
    submittedDuringCheck !== null &&
    checkedAfterSubmit === null &&
    (!submissionStands || aliasPreview.preview.status !== 'checking')
  )
    setSubmittedDuringCheck(null);
  const alias =
    aliasPreview.preview.status === 'ready' || aliasPreview.preview.status === 'resumed'
      ? aliasPreview.preview.alias
      : null;
  const urlPrefix =
    selectedWorkspace === undefined
      ? null
      : `${new URL(configuredClients().cloudServer).host}/${selectedWorkspace.alias}/`;
  const previewUrl = alias === null || urlPrefix === null || blocked ? null : urlPrefix + alias;
  const shownFailure =
    failure === null ||
    failure.failure.reason === 'forbidden' ||
    failure.failure.reason === 'unavailable' ||
    (failure.failure.reason === 'plan-limit' &&
      failure.request.workspace.workspaceId === atBrainLimit?.workspaceId) ||
    (failure.failure.reason === 'alias-taken' &&
      (failure.request.workspace.workspaceId !== selectedWorkspace?.workspaceId ||
        failure.request.name !== trimmedName))
      ? null
      : failure;
  const targetName = selectedWorkspace?.name ?? '';
  const audienceChoices = {
    team: { value: 'team', label: t`Everyone in ${targetName}`, icon: Building2 },
    restricted: { value: 'restricted', label: t`Only people added`, icon: Lock },
  } as const;
  const audienceItems = Object.values(audienceChoices);
  const selectedAudience = audienceChoices[audience];
  const workspaceChoices = workspaces.map((candidate) => ({
    value: candidate.workspaceId,
    label: candidate.name,
  }));
  const canSubmit =
    !busy &&
    selectedWorkspace !== undefined &&
    !blocked &&
    trimmedName !== '' &&
    nameProblem === null &&
    creationDescription !== null &&
    (alias !== null || aliasPreview.preview.status === 'checking');

  const planLimitRemedy = (workspace: CatalogWorkspace): string => {
    if (planLimitBilling !== undefined) return planLimitBilling(workspace).remedy;
    return workspace.canManageBilling
      ? t`Upgrade the plan to create more.`
      : t`Ask a workspace owner to upgrade the plan.`;
  };
  const failureMessage = (
    result: CreateBrainFailure,
    workspace: CatalogWorkspace,
    brainName: string,
  ): ReactNode => {
    switch (result.reason) {
      case 'browser-storage-unavailable':
        return t`Browser storage is unavailable. Allow this site to store data or free up space, then try again.`;
      case 'check-brain':
        return t`Couldn't confirm the change. Check the brain's details before trying again.`;
      case 'alias-taken':
        return t`Another brain just took that URL. Check the new URL and create the brain again.`;
      case 'unavailable':
        return t`This workspace is no longer available.`;
      case 'forbidden':
        return t`You don't have permission to create brains in this workspace.`;
      case 'failed':
      case 'try-again':
        return renderLocalizedMessage(
          msg({ message: "We couldn't create {brainName}. Try again." }),
          { brainName: renderEntityName(brainName) },
        );
      case 'workspace-read-only':
        return t(
          REASON_COPY.workspace_read_only(
            workspace.canManageBilling ? 'subscribe-to-create-brains' : 'ask-owner',
          ),
        );
      case 'plan-limit': {
        const reached =
          result.limit === ('brainCount' satisfies MeasureId)
            ? t(REASON_COPY.plan_limit(result.maximum))
            : t`This workspace has reached a limit of its plan.`;
        return `${reached} ${planLimitRemedy(workspace)}`;
      }
    }
  };
  const creationStatus = (): string | null => {
    if (attempt.kind !== 'waiting') return null;
    const creating = attempt.request.name;
    if (attempt.reach === 'unreachable')
      return t`Can't reach OpenKnowledge. Still waiting for ${creating}.`;
    if (!attempt.announced) return null;
    return t`Setting up ${creating}. You can close this window; ${creating} is already in your workspace, marked as setting up until it's ready.`;
  };
  const billingLinks = (workspace: CatalogWorkspace): ReactNode => {
    if (planLimitBilling !== undefined) {
      const { link } = planLimitBilling(workspace);
      return link === null ? null : <> {link}</>;
    }
    if (!billingOffered(workspace)) return null;
    return (
      <>
        {' '}
        <TextLink
          href={workspaceAppBillingPath(workspace.alias)}
          data-testid="web-create-billing-link"
        >
          <Trans>Open Billing</Trans>
        </TextLink>
      </>
    );
  };
  const failureBillingLinks =
    shownFailure !== null &&
    (shownFailure.failure.reason === 'plan-limit' ||
      shownFailure.failure.reason === 'workspace-read-only')
      ? billingLinks(shownFailure.request.workspace)
      : null;

  const create = async (checkedAlias: string) => {
    if (selectedWorkspace === undefined || creationDescription === null) return;
    const brainName = trimmedName;
    attemptCount.current += 1;
    const handle = startCreationAttempt(
      api,
      {
        workspace: selectedWorkspace,
        name: brainName,
        description: creationDescription,
        alias: checkedAlias,
        audience: creationAudience,
      },
      attemptCount.current,
      dispatchAttempt,
      onAccepted === undefined
        ? undefined
        : (accepted) =>
            onAccepted({
              ...accepted,
              workspace: selectedWorkspace,
              name: brainName,
              audience: creationAudience,
            }),
    );
    attemptRef.current = handle;
    const result = await handle.settled;
    if (result === null) return;
    if (result.ok) {
      onCreated({ workspace: selectedWorkspace, alias: result.alias, name: brainName });
      return;
    }
    if (result.reason === 'signed-out') {
      onSignedOut();
      return;
    }
    showFailureToast(failureMessage(result, selectedWorkspace, brainName));
    if (result.reason === 'alias-taken') aliasPreview.refresh();
    if (result.reason === 'forbidden' || result.reason === 'unavailable') {
      const refusedId = selectedWorkspace.workspaceId;
      const reason = result.reason;
      setRefusals((current) => new Map(current).set(refusedId, reason));
      onPermissionRefused?.();
    }
  };

  const onSubmit = async (event: SyntheticEvent<HTMLFormElement, SubmitEvent>) => {
    event.preventDefault();
    if (!canSubmit || creationDescription === null) return;
    if (alias === null) {
      setSubmittedDuringCheck({ check: aliasPreview.check, description: creationDescription });
      return;
    }
    await create(alias);
  };

  const createAfterCheck = useEffectEvent((checkedAlias: string) => {
    setSubmittedDuringCheck(null);
    if (!busy) void create(checkedAlias);
  });
  useEffect(() => {
    if (checkedAfterSubmit !== null) createAfterCheck(checkedAfterSubmit);
  }, [checkedAfterSubmit]);

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-lg"
        data-testid="web-create-project-dialog"
        initialFocus={nameRef}
        finalFocus={finalFocus}
      >
        <DialogHeader>
          <DialogTitle>
            <Trans>Create new brain</Trans>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <form id={formId} onSubmit={onSubmit} className="space-y-6">
            {atBrainLimit !== null ? (
              <p
                id={brainLimitId}
                className="text-1sm text-destructive"
                data-testid="web-create-brain-limit"
              >
                {t`This workspace has reached its plan's brain limit.`}{' '}
                {planLimitRemedy(atBrainLimit)}
                {billingLinks(atBrainLimit)}
              </p>
            ) : null}
            {workspaces.length > 1 ? (
              <Field>
                <FieldLabel nativeLabel={false} render={<div />}>
                  <Trans>Workspace</Trans>
                </FieldLabel>
                <Select
                  items={workspaceChoices}
                  value={selectedWorkspaceId}
                  onValueChange={(next) => {
                    if (next !== null) setSelectedWorkspaceId(next);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger data-testid="web-create-workspace">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaceChoices.map((choice) => (
                      <SelectItem key={choice.value} value={choice.value}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
            <Field invalid={nameProblem !== null}>
              <FieldLabel>
                <Trans>Brain name</Trans>
              </FieldLabel>
              <FieldControl
                ref={nameRef}
                value={name}
                placeholder={t`Team Wiki`}
                onValueChange={setName}
                readOnly={busy}
                className="read-only:cursor-not-allowed read-only:bg-input/50 read-only:opacity-50 dark:read-only:bg-input/80"
                autoComplete="off"
                {...(atBrainLimit === null ? {} : { 'aria-describedby': brainLimitId })}
                data-testid="web-create-name"
              />
              {nameProblem !== null ? (
                <FieldError match className={URL_LINE_HEIGHT} data-testid="web-create-name-error">
                  {nameProblem}
                </FieldError>
              ) : urlPrefix !== null && atBrainLimit === null ? (
                <BrainUrlPreview
                  id={urlId}
                  testId="web-create-url"
                  status={
                    unavailable
                      ? 'unavailable'
                      : blocked
                        ? 'forbidden'
                        : aliasPreview.preview.status
                  }
                  prefix={urlPrefix}
                  alias={alias}
                  retry={() => {
                    aliasPreview.refresh();
                    nameRef.current?.focus();
                  }}
                />
              ) : null}
            </Field>
            <BrainUrlAnnouncement
              testId="web-create-url-announcement"
              text={
                nameProblem !== null ||
                trimmedName === '' ||
                selectedWorkspace === undefined ||
                atBrainLimit !== null
                  ? null
                  : previewUrl !== null
                    ? t`URL: ${previewUrl}`
                    : unavailable || aliasPreview.preview.status === 'unavailable'
                      ? t`This workspace is no longer available.`
                      : blocked || aliasPreview.preview.status === 'forbidden'
                        ? t`You don't have permission to create brains in this workspace.`
                        : aliasPreview.preview.status === 'failed'
                          ? t`Couldn't check the URL.`
                          : submittedDuringCheck !== null
                            ? t`Checking the URL`
                            : null
              }
            />
            <Field invalid={descriptionProblem !== null}>
              <FieldLabel>
                <Trans>Description</Trans>{' '}
                <span className="font-normal text-muted-foreground">
                  <Trans>(optional)</Trans>
                </span>
              </FieldLabel>
              <FieldControl
                render={
                  <Textarea
                    ref={(field: HTMLTextAreaElement | null) =>
                      field === null ? undefined : keepOnOneLine(field)
                    }
                    className="max-h-32"
                  />
                }
                value={description}
                onValueChange={(next: string) => setDescription(foldLineBreaks(next))}
                onKeyDown={submitOnEnter}
                disabled={busy}
                autoComplete="off"
                data-testid="web-create-description"
              />
              {descriptionProblem === null ? (
                <FieldDescription>{t`Tells people and agents what this brain holds`}</FieldDescription>
              ) : (
                <FieldError match>{descriptionProblem}</FieldError>
              )}
            </Field>
            {selectedWorkspace?.kind === 'team' ? (
              <Field>
                <FieldLabel nativeLabel={false} render={<div />}>
                  <Trans>Who has access</Trans>
                </FieldLabel>
                <Select
                  items={audienceItems}
                  value={audience}
                  onValueChange={(next) => {
                    if (next !== null) setAudience(next);
                  }}
                  disabled={busy}
                >
                  <SelectTrigger>
                    <SelectValue className="flex min-w-0 items-center gap-2">
                      <selectedAudience.icon aria-hidden="true" className="text-muted-foreground" />
                      <span className="truncate">{selectedAudience.label}</span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {audienceItems.map((choice) => (
                      <SelectItem key={choice.value} value={choice.value}>
                        <span className="flex items-center gap-2">
                          <choice.icon aria-hidden="true" className="text-muted-foreground" />
                          {choice.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
            {shownFailure !== null ? (
              <div data-testid="web-create-error" className="text-1sm text-destructive">
                <DialogFailureMessage>
                  <p role="alert">
                    {failureMessage(
                      shownFailure.failure,
                      shownFailure.request.workspace,
                      shownFailure.request.name,
                    )}
                  </p>
                </DialogFailureMessage>
                {failureBillingLinks}
              </div>
            ) : null}
            <p
              role="status"
              aria-live="polite"
              className="text-1sm text-muted-foreground empty:sr-only"
              data-testid="web-create-status"
            >
              {creationStatus()}
            </p>
          </form>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => close(false)}>
            {busy ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={!busy && !canSubmit}
            focusableWhenDisabled={blocked}
            aria-describedby={
              atBrainLimit !== null ? brainLimitId : refusalShown ? urlId : undefined
            }
            aria-busy={busy}
            data-testid="web-create-submit"
          >
            {busy ? <Spinner aria-hidden="true" /> : null}
            <span>{busy ? <Trans>Creating</Trans> : <Trans>Create brain</Trans>}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
