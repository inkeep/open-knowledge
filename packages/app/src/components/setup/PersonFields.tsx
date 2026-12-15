import { ACCOUNT_NAME_MAX_LENGTH } from '@inkeep/openknowledge-core/account-name';
import { Trans, useLingui } from '@lingui/react/macro';
import { type RefObject, useId } from 'react';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import type { PersonNameProblem } from './setup-workspace';

export function PersonNameField({
  name,
  problem,
  readOnly,
  inputRef,
  onNameChange,
}: {
  name: string;
  problem: PersonNameProblem | null;
  readOnly: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onNameChange: (name: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const errorId = `${id}-error`;

  const message = (value: PersonNameProblem): string => {
    const maximum = ACCOUNT_NAME_MAX_LENGTH;
    switch (value) {
      case 'empty':
        return t`Enter your name.`;
      case 'too-long':
        return t`Keep the name to ${maximum} characters or fewer.`;
      case 'unusable':
        return t`Use visible characters, with no line breaks or hidden formatting characters.`;
    }
  };

  return (
    <Field data-invalid={problem !== null}>
      <FieldLabel htmlFor={id}>
        <Trans>Your name</Trans>
      </FieldLabel>
      <Input
        ref={inputRef}
        id={id}
        value={name}
        onChange={(event) => onNameChange(event.target.value)}
        required
        readOnly={readOnly}
        autoComplete="name"
        aria-invalid={problem !== null}
        aria-describedby={problem === null ? undefined : errorId}
        className="bg-card dark:bg-card"
        data-testid="setup-person-name"
      />
      {problem === null ? null : (
        <FieldError id={errorId} data-testid="setup-person-name-error">
          {message(problem)}
        </FieldError>
      )}
    </Field>
  );
}

export function NewsletterField({
  checked,
  disabled,
  onCheckedChange,
}: {
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <Field orientation="horizontal" className="items-center gap-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className="bg-card dark:bg-card"
        data-testid="setup-newsletter"
      />
      <FieldLabel htmlFor={id} className="font-normal">
        <Trans>Email me product updates and tips</Trans>
      </FieldLabel>
    </Field>
  );
}
