import { useEffect, useState } from 'react';
import { FeedbackFormDialog } from '@/components/FeedbackFormDialog';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { proactiveCardsSession } from '@/lib/proactive-cards-store';

export function FeedbackMenuTrigger() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    return subscribeLocalMenuAction(['send-feedback'], () => {
      setOpen(true);
    });
  }, []);

  return (
    <FeedbackFormDialog
      open={open}
      onOpenChange={setOpen}
      source="help_menu"
      onSuccess={() => proactiveCardsSession.complete('feedback', Date.now())}
    />
  );
}
