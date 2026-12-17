import { Trans, useLingui } from '@lingui/react/macro';
import { type RefObject, useId } from 'react';
import { Switch } from '@/components/ui/base-switch';
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { CreateWorkspaceActions, mayCreate } from './CreateWorkspaceActions';
import type { CreateFormEvent, CreateFormState, CreateNameProblem } from './create-form-state';
import { NewsletterField, PersonNameField } from './PersonFields';
import { teamSeatsBilled } from './plan-offer-state';
import { isCreating, type SetupActionState } from './setup-action-state';
import type { SignedInSetupAccount } from './setup-page-state';
import { TEAM_NAME_MAX_LENGTH, workspaceAliasPreview } from './setup-workspace';

export function WorkspaceDetailsForm({
  account,
  form,
  offersNewsletter,
  dispatch,
  action,
  personInput,
  teamInput,
  onSubmit,
}: {
  account: SignedInSetupAccount;
  form: CreateFormState;
  offersNewsletter: boolean;
  dispatch: (event: CreateFormEvent) => void;
  action: SetupActionState;
  personInput: RefObject<HTMLInputElement | null>;
  teamInput: RefObject<HTMLInputElement | null>;
  onSubmit: () => void;
}) {
  const creating = isCreating(action);

  return (
    <form
      className="flex flex-col gap-6"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (mayCreate(form, action)) onSubmit();
      }}
      data-testid="setup-details-form"
    >
      <div className="flex flex-col gap-4">
        {form.asksAboutPerson ? (
          <PersonNameField
            name={form.personName}
            problem={form.personNameProblem}
            readOnly={creating}
            inputRef={personInput}
            onNameChange={(personName) => dispatch({ kind: 'person-name-edited', personName })}
          />
        ) : null}
        {form.start === 'team' ? (
          <TeamFields
            account={account}
            form={form}
            dispatch={dispatch}
            creating={creating}
            nameInput={teamInput}
          />
        ) : null}
        {offersNewsletter ? (
          <NewsletterField
            checked={form.newsletter}
            disabled={creating}
            onCheckedChange={(on) => dispatch({ kind: 'newsletter-switched', on })}
          />
        ) : null}
      </div>

      <CreateWorkspaceActions form={form} action={action} />
    </form>
  );
}

function TeamFields({
  account,
  form,
  dispatch,
  creating,
  nameInput,
}: {
  account: SignedInSetupAccount;
  form: CreateFormState;
  dispatch: (event: CreateFormEvent) => void;
  creating: boolean;
  nameInput: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useLingui();
  const ids = useId();
  const { teamName, companyAccess, nameProblem } = form;
  const nameMessage = (problem: CreateNameProblem): string => {
    switch (problem) {
      case 'empty':
        return t`Enter a team name.`;
      case 'too-long':
        return t`Use ${TEAM_NAME_MAX_LENGTH} characters or fewer.`;
      case 'rejected':
        return t`This team name could not be used. Enter a name of 1 to ${TEAM_NAME_MAX_LENGTH} characters.`;
    }
  };
  const nameErrorId = `${ids}-name-error`;
  const urlId = `${ids}-url`;
  const host = new URL(configuredClients().cloudServer).host;
  return (
    <div className="flex flex-col gap-4" data-testid="setup-team-fields">
      <Field data-invalid={nameProblem !== null}>
        <FieldLabel htmlFor={`${ids}-name`}>
          <Trans>Team name</Trans>
        </FieldLabel>
        <Input
          ref={nameInput}
          id={`${ids}-name`}
          value={teamName}
          onChange={(event) => dispatch({ kind: 'name-edited', teamName: event.target.value })}
          required
          readOnly={creating}
          aria-invalid={nameProblem !== null}
          aria-describedby={nameProblem !== null ? `${nameErrorId} ${urlId}` : urlId}
          className="bg-card dark:bg-card"
          data-testid="setup-team-name"
        />
        {nameProblem !== null ? (
          <FieldError id={nameErrorId} data-testid="setup-team-name-error">
            {nameMessage(nameProblem)}
          </FieldError>
        ) : null}
      </Field>
      <div className="flex flex-col gap-2" id={urlId}>
        <p className="font-medium text-sm">
          <Trans>Workspace URL</Trans>
        </p>
        <p
          className="break-all rounded-md border bg-muted/50 px-3 py-2 font-mono text-muted-foreground text-sm"
          data-testid="setup-workspace-url"
        >
          {host}/{workspaceAliasPreview(teamName)}
        </p>
      </div>
      {companyAccess.kind === 'offered' ? (
        <CompanyAccessChoice
          id={`${ids}-company-access`}
          domain={companyAccess.domain}
          addsSeats={teamSeatsBilled(account.offers)}
          checked={companyAccess.on}
          disabled={creating}
          onCheckedChange={(on) => dispatch({ kind: 'company-access-switched', on })}
        />
      ) : null}
    </div>
  );
}

function CompanyAccessChoice({
  id,
  domain,
  addsSeats,
  checked,
  disabled,
  onCheckedChange,
}: {
  id: string;
  domain: string;
  addsSeats: boolean;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <Field
      orientation="horizontal"
      className="rounded-lg border bg-background px-4 py-3"
      data-testid="setup-company-access"
    >
      <FieldContent>
        <FieldLabel htmlFor={id}>
          <span>
            <Trans>
              Let anyone at <span dir="ltr">{domain}</span> join
            </Trans>
          </span>
        </FieldLabel>
        <FieldDescription id={`${id}-description`}>
          <Trans>
            Anyone with a Google Workspace account at <span dir="ltr">{domain}</span> can join as a
            member, without an invitation.
          </Trans>{' '}
          {addsSeats ? (
            <>
              <span>
                <Trans>Each person who joins adds a seat.</Trans>
              </span>{' '}
            </>
          ) : null}
          <span>
            <Trans>You can remove this later in Settings › Members.</Trans>
          </span>
        </FieldDescription>
      </FieldContent>
      <Switch
        id={id}
        aria-describedby={`${id}-description`}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        data-testid="setup-company-access-switch"
      />
    </Field>
  );
}
