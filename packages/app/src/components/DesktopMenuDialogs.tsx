import { CrashReportingBoundary } from '@/components/AppErrorBoundary';
import { FeedbackMenuTrigger } from '@/components/FeedbackMenuTrigger';
import { ReportBugMenuTrigger } from '@/components/ReportBugMenuTrigger';

export function DesktopMenuDialogs() {
  return (
    <>
      <CrashReportingBoundary>
        <ReportBugMenuTrigger />
      </CrashReportingBoundary>
      <CrashReportingBoundary>
        <FeedbackMenuTrigger />
      </CrashReportingBoundary>
    </>
  );
}
