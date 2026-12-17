import { type PublicApiOutputs, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import type { z } from 'zod';
import { Skeleton } from '@/components/ui/skeleton';
import { TextLink } from '@/components/ui/text-link';
import { SUPPORT_EMAIL, supportMailtoUrl } from '@/lib/bug-report-support';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { offersWorkspaceDeletion, workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { planOffersReadOptions, workspaceListReadOptions } from '@/lib/data/settings-reads';
import { type SettingsWriteHost, workspaceDetailsWrite } from '@/lib/data/settings-write';
import { operationTextRule } from '@/settings/kit/operation-rule';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsReadOnlyRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsTextEditRow } from '@/settings/kit/settings-text-edit-row';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { useDescriptionField } from './description-field';
import { planState } from './plan-state-text';
import {
  type WorkspaceDangerZoneProps,
  WorkspaceDangerZoneSection,
} from './WorkspaceDangerZoneSection';

const WORKSPACE_NAME_RULE = operationTextRule(publicApiContract.workspaces.update, 'name');

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export interface WorkspaceGeneralSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly deleted: WorkspaceDangerZoneProps['deleted'];
  readonly billing?: {
    readonly configured: boolean | undefined;
    readonly link: ReactNode;
  };
}

interface WorkspaceDetailsProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly location: string;
  readonly open: () => void;
  readonly entry: WorkspaceEntry;
}

export function WorkspaceGeneralPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-12">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        {[['name', 'description', 'url'], ['plan']].map((rows) => (
          <div key={rows[0]} className="flex flex-col gap-4">
            <Skeleton className="h-5 w-32" />
            <SettingsActionGroup>
              {rows.map((row) => (
                <SettingsActionRowSkeleton key={row} />
              ))}
            </SettingsActionGroup>
          </div>
        ))}
      </div>
    </SettingsSearchLoading>
  );
}

export function WorkspaceGeneralSection({
  host,
  scope,
  location,
  open,
  unavailable,
  billing,
  deleted,
}: WorkspaceGeneralSectionProps) {
  const [renderedAt] = useState(() => Date.now());
  const list = useQuery(workspaceListReadOptions(host, scope));
  const entry = list.data?.items.find((candidate) => candidate.id === scope.workspaceId);
  if (list.data === undefined)
    return list.isError ? (
      unavailable({ retry: () => void list.refetch() })
    ) : (
      <WorkspaceGeneralPlaceholder />
    );
  if (entry === undefined) return unavailable({ retry: () => void list.refetch() });
  const access = workspaceSettingsAccess(entry);
  return (
    <>
      <WorkspaceDetails
        key={`details:${scope.workspaceId}`}
        host={host}
        scope={scope}
        location={location}
        open={open}
        entry={entry}
      />
      <SettingsSectionLayout entry="workspaceGeneral.plan" searchUnit="whole">
        <SettingsActionGroup>
          <PlanRow
            host={host}
            scope={scope}
            entry={entry}
            configured={billing?.configured}
            now={renderedAt}
            link={billing === undefined || billing.configured === false ? null : billing.link}
          />
        </SettingsActionGroup>
      </SettingsSectionLayout>
      {offersWorkspaceDeletion(access) ? (
        <WorkspaceDangerZoneSection
          key={scope.workspaceId}
          host={host}
          scope={scope}
          entry={entry}
          deleted={deleted}
        />
      ) : null}
    </>
  );
}

function WorkspaceDetails({ host, scope, location, open, entry }: WorkspaceDetailsProps) {
  const { t } = useLingui();
  const nameIssue = (issue: z.core.$ZodIssue): string => {
    if (issue.code !== 'too_big') return t`Enter a workspace name.`;
    const maximum = Number(issue.maximum);
    return t`Keep the name to ${maximum} characters or fewer.`;
  };
  const workspaceName = entry.name;
  const origin = configuredClients().cloudServer;
  const url = `${origin}/${entry.alias}`;
  const urlChange = supportMailtoUrl(
    t`Change the URL of the workspace ${workspaceName}`,
    t`Please change the URL of the workspace ${workspaceName} from ${url} to: `,
  );
  const binding = { host, write: workspaceDetailsWrite, scope };
  const failureWords = {
    refused: t`You don't have permission to change this workspace's details.`,
    hidden: t`This workspace is unavailable. Reload the page.`,
    unconfirmed: t`Couldn't confirm the change. Check the name before trying again.`,
    failed: t`Couldn't save the changes. Try again.`,
  };
  const description = useDescriptionField('workspace', entry.description);
  return (
    <SettingsSectionLayout entry="workspaceGeneral.details">
      <SettingsActionGroup>
        <SettingsTextEditRow
          entry="workspaceGeneral.name"
          value={entry.name}
          editLabel={t`Edit name`}
          binding={binding}
          location={location}
          open={open}
          rule={WORKSPACE_NAME_RULE}
          issueMessage={nameIssue}
          intent={(typed) => ({ name: typed })}
          confirmation={(shown) => t`Name set to ${shown}`}
          failureWords={failureWords}
        />
        <SettingsTextEditRow
          {...description}
          entry="workspaceGeneral.description"
          binding={binding}
          location={location}
          open={open}
          failureWords={{
            ...failureWords,
            unconfirmed: t`Couldn't confirm the change. Check the description before trying again.`,
          }}
        />
        <SettingsReadOnlyRow
          entry="workspaceGeneral.url"
          description={
            <Trans>
              To change it, contact{' '}
              <TextLink href={urlChange} translate="no">
                {SUPPORT_EMAIL}
              </TextLink>
            </Trans>
          }
        >
          <SettingsUrlValue path={entry.alias} origin={origin} copyLabel={t`Copy workspace URL`} />
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function PlanRow({
  host,
  scope,
  entry,
  configured,
  now,
  link,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly entry: WorkspaceEntry;
  readonly configured: boolean | undefined;
  readonly now: number;
  readonly link: ReactNode;
}) {
  const { i18n } = useLingui();
  const plans = useQuery({
    ...planOffersReadOptions(host, scope),
    enabled: configured === true,
  }).data;
  const plan =
    configured === false
      ? { name: entry.plan.name ?? entry.plan.id, detail: null }
      : planState(entry, plans, now, i18n.locale);
  return (
    <SettingsActionRow entry={null} action={link}>
      <SettingsRowLabel label={plan.name} description={plan.detail ?? undefined} />
    </SettingsActionRow>
  );
}
