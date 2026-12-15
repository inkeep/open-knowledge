import type { CompanyDomainRefusal, PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { type UseQueryResult, useIsMutating, useMutation } from '@tanstack/react-query';
import { type RefObject, useRef } from 'react';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { Button } from '@/components/ui/base-button';
import { deriveCompanyAccessView } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  type CompanyDomainRequest,
  closesActionDialog,
  companyDomainApproval,
  companyDomainRemoval,
  type WorkspaceActionDefinition,
  WorkspaceActionError,
  workspaceActionKey,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import { absoluteTime } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsSearchLoading } from '@/settings/search/settings-search';

type ApprovedDomain = PublicApiOutputs['workspaces']['companyDomains']['list']['items'][number];

interface PendingChange {
  readonly kind: 'approve' | 'remove';
  readonly domain: string;
}

export function WorkspaceCompanyAccess({
  host,
  scope,
  domains,
  companyDomain,
  fallbackFocus,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly domains: UseQueryResult<PublicApiOutputs['workspaces']['companyDomains']['list']>;
  readonly companyDomain: string | null;
  readonly fallbackFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useLingui();
  const changes = useConfirmationRequest<PendingChange>();
  const confirm = (change: PendingChange) => changes.ask(change, null);
  const list = useRef<HTMLDivElement>(null);
  const busy =
    useIsMutating({ mutationKey: workspaceActionKey(companyDomainApproval, scope) }) +
      useIsMutating({ mutationKey: workspaceActionKey(companyDomainRemoval, scope) }) >
    0;
  const description = t`People with a Google Workspace account at an approved domain can join this workspace as members, without an invitation. Members at an approved domain can also invite others from the same domain.`;
  if (domains.data === undefined)
    return (
      <SettingsSectionLayout
        entry="members.companyAccess"
        searchUnit="whole"
        description={description}
      >
        {domains.isError ? (
          <ShellLoadError
            message={t`Couldn't load the approved company domains.`}
            onRetry={() => void domains.refetch()}
          />
        ) : (
          <CompanyAccessPlaceholder />
        )}
      </SettingsSectionLayout>
    );
  const view = deriveCompanyAccessView({ approved: domains.data.items, companyDomain });
  const companyAccess = (approved: readonly ApprovedDomain[], offer: string | null) => (
    <SettingsSectionLayout
      entry="members.companyAccess"
      searchUnit="whole"
      description={description}
    >
      <div ref={list} tabIndex={-1} className="outline-none">
        <SettingsActionGroup>
          {approved.map((row) => (
            <ApprovedDomainRow
              key={row.domain}
              row={row}
              now={domains.dataUpdatedAt}
              disabled={busy}
              remove={() => confirm({ kind: 'remove', domain: row.domain })}
            />
          ))}
          {offer === null ? null : (
            <SettingsActionRow
              entry={null}
              action={
                <Button
                  variant="outline-mono"
                  size="sm"
                  disabled={busy}
                  aria-label={t`Approve ${offer}`}
                  onClick={() => confirm({ kind: 'approve', domain: offer })}
                >
                  <Trans>Approve</Trans>
                </Button>
              }
            >
              <SettingsRowLabel
                label={<span translate="no">{offer}</span>}
                description={t`Your Google Workspace domain`}
              />
            </SettingsActionRow>
          )}
        </SettingsActionGroup>
      </div>
    </SettingsSectionLayout>
  );
  const shown = (() => {
    switch (view.kind) {
      case 'hidden':
        return null;
      case 'offer':
        return companyAccess([], view.offer);
      case 'listed':
        return companyAccess(view.approved, view.offer);
      default: {
        const exhaustive: never = view;
        return exhaustive;
      }
    }
  })();
  return (
    <>
      {shown}
      {changes.request === null ? null : (
        <CompanyDomainConfirmation
          key={changes.request.attempt}
          host={host}
          scope={scope}
          request={changes.request}
          finalFocus={(request) =>
            confirmationReturnFocus(request, list.current ?? fallbackFocus.current)
          }
          close={changes.close}
        />
      )}
    </>
  );
}

function CompanyAccessPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-2">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          <SettingsActionRowSkeleton value="short" />
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}

function ApprovedDomainRow({
  row,
  now,
  disabled,
  remove,
}: {
  readonly row: ApprovedDomain;
  readonly now: number;
  readonly disabled: boolean;
  readonly remove: () => void;
}) {
  const { t, i18n } = useLingui();
  const domain = row.domain;
  const approver = row.approvedBy.name;
  const approvedOn = absoluteTime(row.approvedAt, i18n.locale, 'date', now) ?? '';
  return (
    <SettingsActionRow
      entry={null}
      action={
        <Button
          variant="destructive"
          size="sm"
          disabled={disabled}
          aria-label={t`Remove ${domain}`}
          onClick={remove}
        >
          <Trans>Remove</Trans>
        </Button>
      }
    >
      <SettingsRowLabel
        label={<span translate="no">{domain}</span>}
        description={t`Approved by ${approver} · ${approvedOn}`}
      />
    </SettingsActionRow>
  );
}

function useDialogCopy(change: PendingChange) {
  const { t } = useLingui();
  const { domain } = change;
  if (change.kind === 'approve') {
    return {
      title: t`Approve ${domain}?`,
      description: (
        <Trans>
          People at{' '}
          <strong className="font-medium text-foreground" translate="no">
            {domain}
          </strong>{' '}
          can join without an invitation.
        </Trans>
      ),
      action: t`Approve`,
      pending: t`Approving`,
      done: t`${domain} approved`,
      destructive: false,
    };
  }
  return {
    title: t`Remove ${domain}?`,
    description: (
      <Trans>
        New people at{' '}
        <strong className="font-medium text-foreground" translate="no">
          {domain}
        </strong>{' '}
        will need an invitation to join. No one is removed. Members' pending invitations to{' '}
        <strong className="font-medium text-foreground" translate="no">
          {domain}
        </strong>{' '}
        are canceled.
      </Trans>
    ),
    action: t`Remove`,
    pending: t`Removing`,
    done: t`${domain} removed`,
    destructive: true,
  };
}

function useFailureMessage(change: PendingChange) {
  const { t } = useLingui();
  const { domain } = change;
  const approving = change.kind === 'approve';
  const refusalMessage = (reason: CompanyDomainRefusal['reason']): string => {
    switch (reason) {
      case 'school_domain':
        return t`Not approved: school domains can't be used for company access.`;
      case 'email_unverified':
        return t`Not approved: verify your email address first.`;
      case 'not_your_email_domain':
      case 'domain_not_proven':
        return t`Not approved: sign in with Google using your Google Workspace account at ${domain}, then try again.`;
    }
  };
  return (error: unknown): string | null => {
    const failure =
      error instanceof WorkspaceActionError ? error.failure : ({ kind: 'failed' } as const);
    switch (failure.kind) {
      case 'superseded':
        return null;
      case 'refused':
      case 'outside-company-domains':
        return approving
          ? t`Not approved: you can't change company access for this workspace.`
          : t`Not removed: you can't change company access for this workspace.`;
      case 'domain-refused':
        return refusalMessage(failure.reason);
      case 'workspace-unavailable':
        return t`This workspace is no longer available.`;
      case 'unanswered':
        return approving
          ? t`It isn't clear whether ${domain} was approved. Try again.`
          : t`It isn't clear whether ${domain} was removed. Try again.`;
      case 'busy':
      case 'limit':
      case 'already-invited':
      case 'already-member':
      case 'invitation-answered':
      case 'brain-access-blocked':
      case 'gone':
      case 'failed':
        break;
    }
    return approving
      ? t`Couldn't approve ${domain}. Try again.`
      : t`Couldn't remove ${domain}. Try again.`;
  };
}

function CompanyDomainConfirmation({
  host,
  scope,
  request,
  finalFocus,
  close,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly request: ConfirmationRequest<PendingChange>;
  readonly finalFocus: (request: ConfirmationRequest<PendingChange>) => HTMLElement | null;
  readonly close: () => void;
}) {
  const change = request.target;
  const copy = useDialogCopy(change);
  const failureMessage = useFailureMessage(change);
  const definition: WorkspaceActionDefinition<CompanyDomainRequest> =
    change.kind === 'approve' ? companyDomainApproval : companyDomainRemoval;
  const action = useMutation({
    ...workspaceActionOptions(host, definition, scope),
    onSuccess: () => {
      toast.show({ title: copy.done, tone: 'success' });
      close();
    },
    onError: (error) => {
      if (!closesActionDialog(error)) return;
      const message = failureMessage(error);
      if (message !== null) toast.show({ title: message, tone: 'error' });
      close();
    },
  });
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={copy.title}
      description={copy.description}
      action={copy.action}
      pendingAction={copy.pending}
      destructive={copy.destructive}
      pending={action.isPending}
      failure={
        action.isError && !closesActionDialog(action.error) ? failureMessage(action.error) : null
      }
      onConfirm={() => action.mutate({ domain: change.domain })}
      finalFocus={() => finalFocus(request)}
    />
  );
}
