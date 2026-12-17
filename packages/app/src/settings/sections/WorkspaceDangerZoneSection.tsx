import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Confirmation } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { workspaceBrainsReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  classifyWorkspaceDeletionFailure,
  workspaceDeletionKey,
  workspaceDeletionOptions,
} from '@/lib/data/workspace-actions';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { DeletionDialog } from '@/settings/kit/deletion-dialog';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { isSubscribed } from './billing-view';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export interface WorkspaceDangerZoneProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly entry: WorkspaceEntry;
  readonly deleted: (remaining: readonly WorkspaceEntry[]) => void;
}

function useDeletionFailure() {
  const { t } = useLingui();
  return (error: unknown): string | null => {
    const failure = classifyWorkspaceDeletionFailure(error);
    switch (failure.kind) {
      case 'superseded':
        return null;
      case 'unanswered':
        return t`It isn't clear whether the workspace was deleted. Reload the page to check.`;
      case 'name-changed':
        return failure.subscriptionCanceled
          ? t`The workspace name has changed. Its subscription is already cancelled, with no refund. Reload the page and try again.`
          : t`The workspace name has changed. Reload the page to check.`;
      case 'subscription-cancelled':
        return failure.retryable
          ? t`The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Try again shortly.`
          : t`The workspace wasn't deleted. Its subscription is already cancelled, with no refund. Contact support@openknowledge.com.`;
      case 'internal':
      case 'billing-not-configured':
        return t`The workspace wasn't deleted. Contact support@openknowledge.com.`;
      case 'deletion-limit':
        return t`This workspace exceeds the brain limit for deleting it here. Contact support@openknowledge.com.`;
      case 'brain-access-blocked':
        return failure.subscriptionCanceled
          ? t`This workspace can't be deleted until we fix a problem with access to one of its brains. Its subscription is already cancelled, with no refund.`
          : t`This workspace can't be deleted until we fix a problem with access to one of its brains.`;
      case 'busy':
        return t`The workspace couldn't be deleted. Try again.`;
      case 'unavailable-shortly':
        return t`The workspace wasn't deleted. Try again shortly.`;
      case 'refused':
        return t`You can't delete this workspace.`;
      case 'failed':
        return t`The workspace couldn't be deleted. Reload the page to check.`;
    }
  };
}

export function WorkspaceDangerZoneSection({
  host,
  scope,
  entry,
  deleted,
}: WorkspaceDangerZoneProps) {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState(false);
  const brains = useQuery(workspaceBrainsReadOptions(host, scope));
  const busy = useIsMutating({ mutationKey: workspaceDeletionKey(scope) }) > 0;
  return (
    <SettingsSectionLayout entry="workspaceGeneral.dangerZone">
      <SettingsActionGroup>
        <SettingsActionRow
          entry="workspaceGeneral.delete"
          action={
            <Button
              variant="destructive"
              size="sm"
              disabled={busy}
              aria-label={t`Delete workspace`}
              onClick={() => setConfirming(true)}
            >
              <Trans>Delete</Trans>
            </Button>
          }
        >
          <SettingsRowLabel />
        </SettingsActionRow>
      </SettingsActionGroup>
      <Confirmation open={confirming} pending={busy} onOpenChange={setConfirming}>
        {confirming ? (
          <WorkspaceDeletionDialog
            host={host}
            scope={scope}
            entry={entry}
            brainIds={brains.data?.items.map((brain) => brain.id) ?? []}
            deleted={deleted}
          />
        ) : null}
      </Confirmation>
    </SettingsSectionLayout>
  );
}

function WorkspaceDeletionDialog({
  host,
  scope,
  entry,
  brainIds,
  deleted,
}: WorkspaceDangerZoneProps & { readonly brainIds: readonly string[] }) {
  const { t } = useLingui();
  const name = entry.name;
  const failureMessage = useDeletionFailure();
  const deletion = useMutation({
    ...workspaceDeletionOptions(host, scope, brainIds),
    onSuccess: (result) => {
      if (result.outcome === 'deleted')
        toast.show({
          title: renderLocalizedMessage(msg({ message: '{name} deleted' }), {
            name: renderEntityName(name),
          }),
          tone: 'success',
        });
      else
        toast.show({
          title: result.subscriptionCanceled
            ? t`This workspace is no longer available. Its subscription is already cancelled, with no refund.`
            : t`This workspace is no longer available.`,
          tone: 'info',
        });
      deleted(result.remaining);
    },
  });
  return (
    <DeletionDialog
      name={name}
      description={
        isSubscribed(entry) ? (
          <Trans>
            Nobody can open {renderEntityName(name)} or its brains. Its subscription is cancelled
            right away, with no refund. This can't be undone.
          </Trans>
        ) : (
          <Trans>
            Nobody can open {renderEntityName(name)} or its brains. This can't be undone.
          </Trans>
        )
      }
      actionLabel={t`Delete workspace`}
      copyLabel={t`Copy workspace name`}
      pending={deletion.isPending}
      failure={deletion.isError ? failureMessage(deletion.error) : null}
      onConfirm={() => deletion.mutate(name)}
    />
  );
}
