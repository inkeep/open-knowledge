import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { useRef } from 'react';
import {
  type CreateFormEvent,
  type CreateFormState,
  hasDetailsStep,
  readCreateSubmission,
} from './create-form-state';
import type { SetupActionEvent } from './setup-action-state';
import type { SignedInSetupAccount } from './setup-page-state';
import {
  type CreatedWorkspace,
  createSetupWorkspace,
  type SavedPersonName,
  type SetupStep,
  subscribeBeforeLeavingSetup,
} from './setup-workspace';

export function useCreateWorkspace({
  api,
  account,
  form,
  offersNewsletter,
  dispatch,
  saveName,
  signIn,
  onCreated,
  onFailed,
  onAction,
}: {
  api: PublicApiClient;
  account: SignedInSetupAccount;
  form: CreateFormState;
  offersNewsletter: boolean;
  dispatch: (event: CreateFormEvent) => void;
  saveName: (name: string) => Promise<SavedPersonName>;
  signIn: () => void;
  onCreated: (workspace: CreatedWorkspace, start: WorkspaceKind) => void;
  onFailed: (submittedFrom: Extract<SetupStep, 'create' | 'details'>) => void;
  onAction: (event: SetupActionEvent) => void;
}) {
  const personInput = useRef<HTMLInputElement>(null);
  const teamInput = useRef<HTMLInputElement>(null);

  const submit = async () => {
    const submission = readCreateSubmission(form);
    dispatch({ kind: 'submitted' });
    if (submission.kind === 'invalid') {
      (submission.personName === null ? teamInput : personInput).current?.focus();
      return;
    }
    onAction({ kind: 'action-started', action: { kind: 'creating' } });
    if (
      submission.personName !== null &&
      (await saveName(submission.personName)) === 'signed-out'
    ) {
      onAction({ kind: 'action-settled' });
      signIn();
      return;
    }
    const result = await createSetupWorkspace(api, submission.input);
    if (result.ok) {
      if (submission.newsletter && offersNewsletter)
        await subscribeBeforeLeavingSetup(api, account.email);
      onCreated(result.workspace, submission.input.kind);
      return;
    }
    onAction({ kind: 'action-settled' });
    if (result.reason === 'signed-out') {
      signIn();
      return;
    }
    onFailed(hasDetailsStep(form) ? 'details' : 'create');
    dispatch({ kind: 'refused', refusal: result });
    if (result.reason === 'invalid-name') teamInput.current?.focus();
  };

  return { submit, personInput, teamInput };
}
