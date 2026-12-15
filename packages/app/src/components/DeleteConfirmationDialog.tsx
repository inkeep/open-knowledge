import type { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useId } from 'react';
import {
  ConfirmationAction,
  ConfirmationCancel,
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

interface DeleteConfirmationProps {
  itemName?: string;
  isSubmitting: boolean;
  unavailableReason?: string | null;
  onDelete: () => Promise<void> | void;
  customTitle?: ReactNode;
  customDescription?: ReactNode;
  customDetail?: ReactNode;
  customConfirmLabel?: string;
  customConfirmLabelBusy?: string;
  finalFocus?: AlertDialogPrimitive.Popup.Props['finalFocus'];
  children?: ReactNode;
}

export function DeleteConfirmationDialog({
  itemName: itemNameProp,
  isSubmitting,
  unavailableReason = null,
  onDelete,
  customTitle,
  customDescription,
  customDetail,
  customConfirmLabel,
  customConfirmLabelBusy,
  finalFocus,
  children,
}: DeleteConfirmationProps) {
  const { t } = useLingui();
  const reasonId = useId();
  const itemName = itemNameProp === undefined ? t`this item` : renderEntityName(itemNameProp);
  const confirmLabel = customConfirmLabel ?? t`Delete`;
  const confirmLabelBusy = customConfirmLabelBusy ?? customConfirmLabel ?? t`Deleting`;
  const description = customDescription ?? (
    <Trans>Are you sure you want to delete {itemName}? This action cannot be undone.</Trans>
  );
  return (
    <AlertDialogContent finalFocus={finalFocus}>
      <AlertDialogHeader>
        <AlertDialogTitle multiline>
          {customTitle ?? <Trans>Delete {itemName}</Trans>}
        </AlertDialogTitle>
        {description === '' && !customDetail ? null : (
          <AlertDialogDescription className="whitespace-pre-wrap">
            {description}
            {customDetail ? (
              <span
                className={description === '' ? 'block' : 'mt-2 block'}
                data-testid="delete-confirmation-detail"
              >
                {customDetail}
              </span>
            ) : null}
          </AlertDialogDescription>
        )}
      </AlertDialogHeader>
      {children ? (
        <div className="-mx-6 min-h-0 flex-1 overflow-y-auto px-6 subtle-scrollbar scroll-fade-mask">
          {children}
        </div>
      ) : null}
      {unavailableReason === null ? null : (
        <p id={reasonId} className="text-sm text-muted-foreground">
          {unavailableReason}
        </p>
      )}
      <ConfirmationStatus pending={isSubmitting} label={confirmLabelBusy} />
      <AlertDialogFooter>
        <ConfirmationCancel pending={isSubmitting}>
          <Trans>Cancel</Trans>
        </ConfirmationCancel>
        <ConfirmationAction
          pending={isSubmitting}
          available={unavailableReason === null}
          describedBy={unavailableReason === null ? undefined : reasonId}
          label={confirmLabel}
          pendingLabel={confirmLabelBusy}
          variant="destructive"
          onConfirm={() => void onDelete()}
        />
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
