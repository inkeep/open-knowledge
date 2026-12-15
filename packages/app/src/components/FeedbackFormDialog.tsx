import { Trans } from '@lingui/react/macro';
import { FeedbackForm } from './FeedbackForm';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './ui/base-dialog';

export const FeedbackFormDialog = ({
  open,
  onOpenChange,
  source,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source?: string;
  onSuccess?: () => void;
}) => {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>How do you like OpenKnowledge?</Trans>
          </DialogTitle>
        </DialogHeader>
        <FeedbackForm
          source={source}
          onSuccess={() => {
            onOpenChange(false);
            onSuccess?.();
          }}
        />
      </DialogContent>
    </Dialog>
  );
};
