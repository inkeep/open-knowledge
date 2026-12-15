import { Plural, Trans } from '@lingui/react/macro';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/base-dialog';

export function TimelineRestoreConfirmation({ laterEdits }: { laterEdits: number }) {
  return (
    <DialogHeader>
      <DialogTitle>
        <Trans>Restore to this version?</Trans>
      </DialogTitle>
      <DialogDescription>
        <Plural
          value={laterEdits}
          one="Rolls back # later edit."
          other="Rolls back # later edits."
        />{' '}
        <Trans>Your current version is saved first, so this is reversible.</Trans>
      </DialogDescription>
    </DialogHeader>
  );
}
