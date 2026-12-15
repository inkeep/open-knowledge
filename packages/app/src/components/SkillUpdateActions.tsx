import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type LucideIcon, RefreshCw, Undo2 } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { EntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Spinner } from '@/components/ui/spinner';
import { useSkillOrigin } from '@/hooks/use-skill-origin';
import { useSkillUpdate } from '@/hooks/use-skill-update';
import { brainRefusalCopy } from '@/lib/brain-refusal-copy';
import { namedMessage } from '@/lib/named-message';
import { foldOrder, type PageAction } from './page-action-fold';
import { usePageActionPopup } from './page-action-interaction';

export function useSkillUpdateActions(
  scope: SkillScope,
  name: string,
  path: string | undefined,
  finalFocus: () => HTMLElement | null,
) {
  const { t } = useLingui();
  const { modified, revertable, updatable } = useSkillOrigin({ scope, name, path });
  const { available, checking, update, revert, updating, reverting } = useSkillUpdate({
    name,
    imported: updatable,
  });
  const [confirming, setConfirming] = useState(false);
  usePageActionPopup(confirming);
  const updateShown = updatable && available;
  const revertShown = updatable && modified && revertable;
  const [started, setStarted] = useState<{
    key: 'update' | 'revert';
    element: Element | null;
  } | null>(null);
  useEffect(() => {
    if (started === null || (started.key === 'update' ? updateShown : revertShown)) return;
    const frame = requestAnimationFrame(() => {
      setStarted(null);
      const active = document.activeElement;
      if (active !== null && active !== document.body && active !== started.element) return;
      finalFocus()?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [started, updateShown, revertShown, finalFocus]);
  const skillName = <EntityName>{name}</EntityName>;
  const updateFailed = (error: unknown) =>
    brainRefusalCopy(error) ??
    namedMessage(msg({ message: "Couldn't update {name}. Try again." }), { name });
  const requestUpdate = () => {
    setStarted({ key: 'update', element: document.activeElement });
    update.reset();
    if (modified) setConfirming(true);
    else update.mutate({ confirmed: false });
  };

  const updateReasonId = useId();
  const revertReasonId = useId();

  function action(
    key: string,
    label: string,
    Icon: LucideIcon,
    pending: boolean,
    reason: string | null,
    reasonId: string,
    onClick: () => void,
  ): PageAction {
    const icon = pending ? <Spinner icon={Icon} aria-hidden /> : <Icon aria-hidden />;
    const disabled = updating || reverting;
    const menuReasonId = `${reasonId}-menu`;
    return {
      key,
      priority: foldOrder.page,
      inline: (
        <>
          <Tooltip>
            <TooltipTrigger
              aria-describedby={reason === null ? undefined : reasonId}
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={label}
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={onClick}
                />
              }
            >
              {icon}
            </TooltipTrigger>
            <TooltipContent side="bottom">{label}</TooltipContent>
          </Tooltip>
          {reason !== null && (
            <span id={reasonId} hidden>
              {reason}
            </span>
          )}
        </>
      ),
      menu: (
        <DropdownMenuItem
          aria-label={label}
          aria-describedby={reason === null ? undefined : menuReasonId}
          label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {icon}
          <span className="flex flex-col">
            {label}
            {reason !== null && (
              <span id={menuReasonId} className="text-muted-foreground text-xs">
                {reason}
              </span>
            )}
          </span>
        </DropdownMenuItem>
      ),
    };
  }
  const controls: PageAction[] = [];
  if (updateShown)
    controls.push(
      action(
        'update',
        updating ? t`Updating` : t`Update`,
        RefreshCw,
        updating,
        reverting ? t`Reverting` : null,
        updateReasonId,
        requestUpdate,
      ),
    );
  else if (updatable && checking)
    controls.push({
      key: 'update',
      priority: foldOrder.page,
      reserveIconSpace: true,
      inline: null,
      menu: null,
    });
  if (revertShown)
    controls.push(
      action(
        'revert',
        reverting ? t`Reverting` : t`Revert`,
        Undo2,
        reverting,
        updating ? t`Updating` : null,
        revertReasonId,
        () => {
          setStarted({ key: 'revert', element: document.activeElement });
          revert.mutate();
        },
      ),
    );
  return {
    controls,
    dialog: (
      <ConfirmationDialog
        finalFocus={finalFocus}
        open={confirming}
        onOpenChange={setConfirming}
        title={<Trans>Update {skillName} over your edits?</Trans>}
        description={
          <Trans>
            You edited this skill and its source has changed. Take upstream replaces your edits with
            the source's version.
          </Trans>
        }
        cancel={t`Keep mine`}
        action={t`Take upstream`}
        pendingAction={t`Updating`}
        destructive={false}
        pending={updating}
        failure={update.isError ? updateFailed(update.error) : null}
        onConfirm={() =>
          update.mutate({ confirmed: true }, { onSuccess: () => setConfirming(false) })
        }
      />
    ),
  };
}
