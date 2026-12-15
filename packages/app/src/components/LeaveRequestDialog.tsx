import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  stayOnEveryLeaveRequest,
  useLeaveRequests,
  useLeaveRequestsHosted,
} from '@/lib/leave-requests';
import { messageContent } from '@/lib/named-message';

export function LeaveRequestDialog() {
  const requests = useLeaveRequests();
  const hosted = useLeaveRequestsHosted();
  const request = hosted ? undefined : requests.at(-1);
  return (
    <AlertDialog
      open={request !== undefined}
      onOpenChange={(open) => {
        if (!open) stayOnEveryLeaveRequest();
      }}
    >
      {request === undefined ? null : (
        <AlertDialogContent data-testid="leave-request-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>{messageContent(request.title)}</AlertDialogTitle>
            <AlertDialogDescription>{request.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={request.stay.run}>
              {request.stay.label}
            </Button>
            {request.actions.map((action) => (
              <Button key={action.label} variant="outline" onClick={action.run}>
                {action.label}
              </Button>
            ))}
            <AlertDialogAction
              variant={request.leave.destructive ? 'destructive' : 'default'}
              onClick={request.leave.run}
            >
              {request.leave.label}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
