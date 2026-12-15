import { type RefObject, useEffect, useRef } from 'react';
import { useFailureToast } from '@/components/failure-toast';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { type JoinRow, rowName } from '@/lib/invitations-for-you';
import { messageContent } from '@/lib/named-message';
import type { CreateFormEvent, CreateFormState } from './create-form-state';
import { JoinWorkspaceForm } from './JoinWorkspaceForm';
import { useJoinFailureText } from './join-failure-text';
import type { JoinWorkspacesFailure } from './join-row';
import { NewsletterField, PersonNameField } from './PersonFields';
import { joiningWorkspaceId, type SetupActionState } from './setup-action-state';

export function JoinDetailsForm({
  row,
  form,
  offersNewsletter,
  dispatch,
  action,
  failure,
  personInput,
  onSubmit,
}: {
  row: JoinRow;
  form: CreateFormState;
  offersNewsletter: boolean;
  dispatch: (event: CreateFormEvent) => void;
  action: SetupActionState;
  failure: JoinWorkspacesFailure | null;
  personInput: RefObject<HTMLInputElement | null>;
  onSubmit: () => void;
}) {
  const alert = useRef<HTMLDivElement>(null);
  const failureText = useJoinFailureText(failure);
  useFailureToast(failureText);
  useEffect(() => {
    if (failure !== null) alert.current?.focus();
  }, [failure]);
  const busy = action.kind !== 'idle';

  return (
    <JoinWorkspaceForm
      workspaceName={rowName(row)}
      joining={joiningWorkspaceId(action) !== null}
      disabled={busy}
      submitTestId="setup-join"
      onSubmit={onSubmit}
      fields={
        <>
          <PersonNameField
            name={form.personName}
            problem={form.personNameProblem}
            readOnly={busy}
            inputRef={personInput}
            onNameChange={(personName) => dispatch({ kind: 'person-name-edited', personName })}
          />
          {offersNewsletter ? (
            <NewsletterField
              checked={form.newsletter}
              disabled={busy}
              onCheckedChange={(on) => dispatch({ kind: 'newsletter-switched', on })}
            />
          ) : null}
        </>
      }
      notices={
        failureText === null ? null : (
          <Alert
            ref={alert}
            tabIndex={-1}
            variant="destructive"
            className="outline-none"
            data-testid="join-workspace-error"
          >
            <AlertDescription>{messageContent(failureText)}</AlertDescription>
          </Alert>
        )
      }
    />
  );
}
