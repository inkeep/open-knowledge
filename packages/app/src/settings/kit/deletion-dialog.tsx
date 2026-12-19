import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useId, useRef, useState } from 'react';
import {
  ConfirmationAction,
  ConfirmationCancel,
  ConfirmationFailure,
  ConfirmationNameCheck,
  ConfirmationStatus,
} from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import {
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

export function DeletionDialog({
  name,
  description,
  actionLabel,
  copyLabel,
  pending,
  failure,
  onConfirm,
  options,
  available = true,
  unavailableReason = null,
  unavailableDescribedBy,
  finalFocus,
}: {
  readonly name: string;
  readonly description: ReactNode;
  readonly actionLabel: string;
  readonly copyLabel: string;
  readonly pending: boolean;
  readonly failure: string | null;
  readonly onConfirm: () => void;
  readonly options?: ReactNode;
  readonly available?: boolean;
  readonly unavailableReason?: string | null;
  readonly unavailableDescribedBy?: string;
  readonly finalFocus?: () => HTMLElement | null;
}) {
  const { t } = useLingui();
  const reasonId = useId();
  const [typed, setTyped] = useState('');
  const confirmInput = useRef<HTMLInputElement>(null);
  const matches = typed === name;
  const confirmable = matches && available;
  return (
    <AlertDialogContent initialFocus={confirmInput} finalFocus={finalFocus} className="z-70">
      <AlertDialogHeader>
        <AlertDialogTitle>
          {renderLocalizedMessage(msg({ message: 'Delete {name}?' }), {
            name: renderEntityName(name),
          })}
        </AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <ConfirmationStatus pending={pending} label={t`Deleting`} />
      <form
        className="flex flex-col gap-2"
        aria-busy={pending}
        onSubmit={(event) => {
          event.preventDefault();
          if (confirmable && !pending) onConfirm();
        }}
      >
        {options}
        <ConfirmationNameCheck
          name={name}
          copyLabel={copyLabel}
          value={typed}
          onValueChange={setTyped}
          pending={pending}
          inputRef={confirmInput}
        />
        <ConfirmationFailure failure={failure} />
        {unavailableReason === null ? null : (
          <p id={reasonId} className="text-sm text-muted-foreground">
            {unavailableReason}
          </p>
        )}
        <AlertDialogFooter className="mt-4">
          <ConfirmationCancel pending={pending}>{t`Cancel`}</ConfirmationCancel>
          <ConfirmationAction
            type="submit"
            pending={pending}
            available={confirmable}
            describedBy={unavailableReason === null ? unavailableDescribedBy : reasonId}
            label={actionLabel}
            pendingLabel={t`Deleting`}
            variant="destructive"
          />
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  );
}
