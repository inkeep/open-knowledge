import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { useEffect, useState } from 'react';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { useBugReport } from '@/lib/bug-report-capture';
import { announceAppReporter } from '@/lib/report-bug';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';

export function CloudReportBugHost() {
  const bugReport = useBugReport();
  const { start } = bugReport;
  const [prefill, setPrefill] = useState<string | undefined>(undefined);

  useEffect(() => {
    const open = () => {
      const pending = takeReportBugPrefill();
      if (pending !== null) setPrefill(pending);
      start({ launcherBorne: true });
    };
    window.addEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    const withdraw = announceAppReporter();
    return () => {
      withdraw();
      window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    };
  }, [start]);

  return (
    <ReportBugDialog
      capture={bugReport.capture}
      onClose={() => {
        bugReport.close();
        setPrefill(undefined);
      }}
      prefill={prefill}
    />
  );
}
