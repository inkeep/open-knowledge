import type { CloudBrain } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { hashKey, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { brainSettingsAccess } from '@/lib/data/settings-access';
import { type SettingsLayerScope, settingsScopeKey } from '@/lib/data/settings-keys';
import { brainReadOptions } from '@/lib/data/settings-reads';
import {
  brainDetailsWrite,
  type SettingsWriteFailure,
  type SettingsWriteHost,
} from '@/lib/data/settings-write';
import { BRAIN_SLUG_RULE } from '@/settings/kit/brain-name';
import { SettingsActionGroup, SettingsReadOnlyRow } from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsTextEditRow } from '@/settings/kit/settings-text-edit-row';
import { SettingsUrlValue } from '@/settings/kit/settings-url-value';
import { SettingsSearchOmitted } from '@/settings/search/settings-search';
import { BrainDangerZoneSection, type BrainDangerZoneSectionProps } from './BrainDangerZoneSection';
import { BrainGeneralPlaceholder } from './BrainSectionPlaceholders';
import { useBrainNameField } from './brain-name-field';
import { useDescriptionField } from './description-field';

export interface SettingsSectionProblem {
  readonly retry: () => void;
}

export interface BrainGeneralSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly workspaceName: string;
  readonly workspaceAlias: string;
  readonly deleted: BrainDangerZoneSectionProps['deleted'];
  readonly moved: BrainDangerZoneSectionProps['moved'];
  readonly peopleLink: BrainDangerZoneSectionProps['peopleLink'];
  readonly settingUp?: boolean;
}

export function BrainGeneralSection({
  host,
  scope,
  location,
  open,
  unavailable,
  workspaceName,
  workspaceAlias,
  deleted,
  moved,
  peopleLink,
  settingUp = false,
}: BrainGeneralSectionProps) {
  const brain = useQuery(brainReadOptions(host, scope));
  const access = brainSettingsAccess(brain.data);
  if (brain.data === undefined && brain.isError)
    return unavailable({ retry: () => void brain.refetch() });
  if (brain.data === undefined || access.status === 'pending') return <BrainGeneralPlaceholder />;
  return (
    <>
      <BrainDetails
        key={hashKey(settingsScopeKey(scope))}
        host={host}
        scope={scope}
        location={location}
        open={open}
        brain={brain.data}
        readOnly={settingUp || !access.allows(brainDetailsWrite)}
        settingUp={settingUp}
        workspaceAlias={workspaceAlias}
        workspaceName={workspaceName}
      />
      <BrainDangerZoneSection
        key={scope.brainId}
        host={host}
        scope={scope}
        brain={brain.data}
        access={access}
        deleted={deleted}
        moved={moved}
        peopleLink={peopleLink}
      />
    </>
  );
}

function aliasTaken(failure: SettingsWriteFailure): boolean {
  return failure.kind === 'declined' && failure.refusal.reason === 'alias_taken';
}

function BrainDetails({
  host,
  scope,
  location,
  open,
  brain,
  readOnly,
  settingUp,
  workspaceAlias,
  workspaceName,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly location: string;
  readonly open: () => void;
  readonly brain: CloudBrain;
  readonly readOnly: boolean;
  readonly settingUp: boolean;
  readonly workspaceAlias: string;
  readonly workspaceName: string;
}) {
  const { t } = useLingui();
  const maximum = BRAIN_SLUG_RULE.maxLength;
  const origin = configuredClients().cloudServer;
  const urlPrefix = `${new URL(origin).host}/${workspaceAlias}/`;
  const brainPath = `${workspaceAlias}/${brain.alias}`;
  const binding = { host, write: brainDetailsWrite, scope };
  const name = useBrainNameField();
  const description = useDescriptionField('brain', brain.description);
  return (
    <SettingsSectionLayout entry="brainGeneral.details">
      <SettingsActionGroup>
        <SettingsTextEditRow
          {...name}
          entry="brainGeneral.name"
          value={brain.name}
          readOnly={readOnly}
          binding={binding}
          location={location}
          open={open}
          intent={(typed) => ({ name: typed })}
        />
        <SettingsTextEditRow
          {...description}
          entry="brainGeneral.description"
          readOnly={readOnly}
          binding={binding}
          location={location}
          open={open}
          failureWords={name.failureWords}
        />
        <SettingsTextEditRow
          entry="brainGeneral.url"
          value={brain.alias}
          shownValue={
            <SettingsUrlValue path={brainPath} origin={origin} copyLabel={t`Copy brain URL`} />
          }
          editLabel={t`Edit URL`}
          readOnly={readOnly}
          binding={binding}
          location={location}
          open={open}
          rule={BRAIN_SLUG_RULE}
          issueMessage={() =>
            t`Use lowercase letters and numbers, with single hyphens between them, up to ${maximum} characters.`
          }
          intent={(typed) => ({ alias: typed })}
          confirmation={(typed) => {
            const url = `${urlPrefix}${typed}`;
            return t`URL set to ${url}`;
          }}
          failureWords={name.failureWords}
          fieldDescription={t`Lowercase letters, numbers and hyphens, up to ${maximum} characters`}
          fieldFailure={(failure) =>
            aliasTaken(failure) ? t`Another brain in ${workspaceName} uses this URL.` : null
          }
          prefix={urlPrefix}
          spacesAsHyphens
        />
        <SettingsReadOnlyRow entry="brainGeneral.mcpAddress">
          <SettingsUrlValue path="mcp" origin={origin} copyLabel={t`Copy MCP address`} />
        </SettingsReadOnlyRow>
      </SettingsActionGroup>
      {settingUp ? (
        <SettingsSearchOmitted>
          <p role="status" className="text-muted-foreground text-sm">
            {t`You can rename this brain and change its URL when setup finishes.`}
          </p>
        </SettingsSearchOmitted>
      ) : null}
    </SettingsSectionLayout>
  );
}
