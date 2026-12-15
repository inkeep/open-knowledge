import { Trans, useLingui } from '@lingui/react/macro';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import type { CreateFailure, CreateFormState } from './create-form-state';
import { isCreating, type SetupActionState } from './setup-action-state';

function createUnconfirmed(form: CreateFormState): boolean {
  return form.failure?.reason === 'unconfirmed';
}

export function mayCreate(form: CreateFormState, action: SetupActionState): boolean {
  return action.kind === 'idle' && !createUnconfirmed(form);
}

export function CreateWorkspaceActions({
  form,
  action,
}: {
  form: CreateFormState;
  action: SetupActionState;
}) {
  const { t } = useLingui();
  const failureMessage = (value: CreateFailure): string => {
    switch (value.reason) {
      case 'offline':
        return t`You appear to be offline. Check your connection and try again.`;
      case 'unavailable':
        return t`OpenKnowledge is temporarily unavailable. Try again in a few minutes.`;
      case 'unconfirmed':
        return t`OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.`;
      case 'failed':
        return t`Your workspace could not be created. Try again.`;
      case 'membership-limit':
        return t`You've reached the workspace membership limit.`;
      case 'personal-workspace-limit':
        return t`You already have a personal workspace.`;
    }
  };

  const failureText = form.failure === null ? null : failureMessage(form.failure);
  useFailureToast(failureText);

  return (
    <>
      {failureText !== null ? (
        <Alert variant="destructive" data-testid="setup-create-error">
          <AlertDescription>{failureText}</AlertDescription>
        </Alert>
      ) : null}

      {createUnconfirmed(form) ? (
        <Button
          type="button"
          variant="outline-mono"
          className="h-11 w-full bg-transparent dark:bg-transparent"
          onClick={() => window.location.assign('/')}
          data-testid="setup-check-workspaces"
        >
          <Trans>Check your workspaces</Trans>
        </Button>
      ) : null}

      <Button
        type="submit"
        className="h-11 w-full"
        disabled={!mayCreate(form, action)}
        data-testid="setup-create"
      >
        {isCreating(action) ? <Spinner className="size-4" /> : null}
        <span>
          <Trans>Create workspace</Trans>
        </span>
      </Button>
    </>
  );
}
