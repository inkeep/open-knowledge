import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { CrashReportingBoundary } from '@/components/AppErrorBoundary';
import { AddToCloudArrival } from '@/components/cloud/AddToCloudArrival';
import { CloudCloseBlockedDialog } from '@/components/cloud/CloudCloseBlockedDialog';
import { DesktopMenuDialogs } from '@/components/DesktopMenuDialogs';
import { ReportBugCrashInviteTrigger } from '@/components/ReportBugCrashInviteTrigger';

export function DesktopWindowDialogs({ bridge }: { bridge: OkDesktopBridge }) {
  return (
    <>
      <CloudCloseBlockedDialog cloud={bridge.cloud} />
      <CrashReportingBoundary>
        <ReportBugCrashInviteTrigger bridge={bridge} />
      </CrashReportingBoundary>
      <CrashReportingBoundary>
        {bridge.config.cloudServer !== null && <AddToCloudArrival bridge={bridge} />}
      </CrashReportingBoundary>
      <DesktopMenuDialogs />
    </>
  );
}
