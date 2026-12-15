import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { msg, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { type RefObject, useEffect } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { LazyOverlay } from '@/components/LazySurface';
import type { CreationPrefill } from '@/components/launcher/creation-watch-state';
import { followPendingBrain } from '@/components/launcher/pending-brain-follower';
import type { AcceptedWebCreation } from '@/components/launcher/WebCreateBrainDialog';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { TextLink } from '@/components/ui/text-link';
import { requestArrivalEditorFocus, withdrawArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import { type CatalogWorkspace, catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { workspaceReads } from '@/lib/data/settings-keys';
import { hashFromDocPath } from '@/lib/doc-hash';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import {
  forgetNewDocumentIntent,
  NEW_DOC_HASH,
  rememberNewDocumentIntent,
} from '@/lib/new-doc-intent';
import {
  noteWritingCarryFailed,
  recordAcceptedBrain,
  takesPendingWriting,
} from '@/lib/pending-brain-record';
import { moveFailedWritingToBrain } from '@/lib/pending-brain-recovery';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { runWritingMove, writingLanded } from '@/lib/writing-move-outcome';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { switchToBrain } from './brain-switch';
import { WORKSPACE_BILLING_SECTION } from './settings-sections';
import { presentWritingMove, tellWritingStayed } from './setup-writing-move';
import { accountApiOf, endShellAccountSession } from './shell-data';
import { shellBrainPath } from './shell-paths';
import { useListedWorkspace } from './use-listed-workspace';

const WebCreateBrainDialog = lazyWithPreload(() =>
  import('@/components/launcher/WebCreateBrainDialog').then((m) => ({
    default: m.WebCreateBrainDialog,
  })),
);

export function preloadCreateBrainDialog(): void {
  void WebCreateBrainDialog.preload();
}

function planLimitBilling(workspace: CatalogWorkspace) {
  const link = (
    <TextLink
      render={
        <Link
          to="/$workspace/~/settings/$"
          params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
        />
      }
      data-testid="web-create-billing-link"
    >
      <Trans>Open Billing</Trans>
    </TextLink>
  );
  if (workspace.canManageBilling) return { remedy: t`Upgrade to add more.`, link };
  if (workspace.canManageMembers) return { remedy: t`Ask an owner to upgrade.`, link };
  return { remedy: t`Ask a workspace owner to upgrade.`, link: null };
}

export function ShellCreateBrainDialog({
  accountId,
  workspace,
  open,
  onOpenChange,
  returnFocusRef,
  refreshBrains,
  prefill = null,
  carryWritingFrom = null,
  onCarry,
}: {
  accountId: string;
  workspace: CatalogWorkspace;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  refreshBrains: () => void;
  prefill?: CreationPrefill | null;
  carryWritingFrom?: string | null;
  onCarry?: (carrying: boolean) => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const listed = useListedWorkspace(accountId, workspace.workspaceId);
  useEffect(() => {
    if (open) void LazyEditorApp.preload();
  }, [open]);
  const writingStayedIn = (fromBrainId: string, name: string) =>
    tellWritingStayed(
      { accountId, fromBrainId, writingName: name },
      renderLocalizedMessage(
        msg({ message: "Your writing couldn't be added to {name}. It's still on this device." }),
        { name: renderEntityName(name) },
      ),
    );
  const carryWriting = async (fromBrainId: string, accepted: AcceptedWebCreation) => {
    const { name } = accepted;
    const outcome = await runWritingMove(() =>
      moveFailedWritingToBrain(accountId, fromBrainId, accepted.brainId),
    );
    if (writingLanded(outcome)) {
      if (outcome.kind === 'old-copy-kept')
        presentWritingMove(outcome, { accountId, fromBrainId, writingName: name }, name);
      return outcome.pages;
    }
    noteWritingCarryFailed(accountId, fromBrainId, {
      brainId: accepted.brainId,
      workspaceAlias: accepted.workspace.alias,
      alias: accepted.alias,
      name,
    });
    writingStayedIn(fromBrainId, name);
    return [];
  };
  const land = async (accepted: AcceptedWebCreation) => {
    const brainPath = shellBrainPath(accepted.workspace.alias, accepted.alias);
    const brainHref = catalogBrainPath(accepted.workspace.alias, accepted.alias);
    const carried = carryWritingFrom === null ? [] : await carryWriting(carryWritingFrom, accepted);
    const [carriedPage] = carried;
    if (carriedPage === undefined) rememberNewDocumentIntent(brainHref);
    requestArrivalEditorFocus(brainPath, carriedPage ?? null);
    await switchToBrain(router, {
      workspace: accepted.workspace.alias,
      brain: accepted.alias,
      name: accepted.name,
      refreshBrains,
      focus: 'stay',
      hash:
        carriedPage === undefined ? NEW_DOC_HASH : hashFromDocPath(storedDocumentPath(carriedPage)),
    });
    const { pathname } = router.state.location;
    if (pathname !== brainPath && !pathname.startsWith(`${brainPath}/`)) {
      withdrawArrivalEditorFocus(brainPath);
      forgetNewDocumentIntent(brainHref);
    }
  };
  const arrive = (accepted: AcceptedWebCreation) => {
    onOpenChange(false);
    refreshBrains();
    if (carryWritingFrom === null) {
      void land(accepted);
      return;
    }
    onCarry?.(true);
    void land(accepted).finally(() => onCarry?.(false));
  };
  const handOff = (accepted: AcceptedWebCreation) => {
    const createdAt = Date.now();
    recordAcceptedBrain(accountId, {
      brainId: accepted.brainId,
      workspaceId: accepted.workspace.workspaceId,
      workspaceAlias: accepted.workspace.alias,
      alias: accepted.alias,
      name: accepted.name,
      description: accepted.description,
      createdAt,
      audience: accepted.audience,
    });
    if (!takesPendingWriting(accountId, accepted.brainId)) {
      console.warn(
        '[create-brain] the new brain could not be recorded on this device, so setup is awaited',
      );
      return false;
    }
    void followPendingBrain(accountApiOf(accountId), accountId, {
      brainId: accepted.brainId,
      createdAt,
    });
    arrive(accepted);
    return true;
  };
  return (
    <LazyOverlay open={open} onDismiss={() => onOpenChange(false)}>
      <WebCreateBrainDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) refreshBrains();
          onOpenChange(next);
        }}
        api={accountApiOf(accountId)}
        workspaces={[listed ?? { ...workspace, canCreateBrains: false }]}
        preferredWorkspaceId={workspace.workspaceId}
        onCreated={({ workspace: createdIn, alias, name }) => {
          onOpenChange(false);
          refreshBrains();
          if (carryWritingFrom !== null) writingStayedIn(carryWritingFrom, name);
          void switchToBrain(router, {
            workspace: createdIn.alias,
            brain: alias,
            name,
            refreshBrains,
            focus: 'heading',
          });
        }}
        onAccepted={handOff}
        onPermissionRefused={() => {
          for (const queryKey of workspaceReads(accountId))
            void queryClient.invalidateQueries({ queryKey });
        }}
        onSignedOut={() => {
          onOpenChange(false);
          endShellAccountSession();
        }}
        finalFocus={() => triggerOrArrivalHeading(returnFocusRef.current)}
        planLimitBilling={planLimitBilling}
        prefill={prefill}
      />
    </LazyOverlay>
  );
}
