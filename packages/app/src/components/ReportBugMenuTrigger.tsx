import { useEffect, useState } from 'react';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { useShownBrain } from '@/lib/brain-scope';
import { useBugReport } from '@/lib/bug-report-capture';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';

export function ReportBugMenuTrigger() {
  const bugReport = useBugReport();
  const shown = useShownBrain();
  const [prefill, setPrefill] = useState<string | undefined>(undefined);

  useEffect(() => {
    return subscribeLocalMenuAction(['report-bug'], (_action, origin) => {
      const pending = takeReportBugPrefill();
      if (pending !== null) setPrefill(pending);
      bugReport.start(origin);
    });
  }, [bugReport.start]);

  return (
    <ReportBugDialog
      capture={bugReport.capture}
      onClose={() => {
        bugReport.close();
        setPrefill(undefined);
      }}
      prefill={prefill}
      systemWide={shown === null}
    />
  );
}
