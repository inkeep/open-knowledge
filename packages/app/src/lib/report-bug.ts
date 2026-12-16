import { CLOUD_REPORT_APP_ATTRIBUTE } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  CLOUD_REPORT_READY_ATTRIBUTE,
  CLOUD_REPORT_READY_EVENT,
  requestCloudReport,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { useSyncExternalStore } from 'react';
import { type BugReportState, launchersLeft, useBugReport } from '@/lib/bug-report-capture';

export type ReportBug =
  | ({ readonly kind: 'desktop'; readonly available: true } & BugReportState)
  | {
      readonly kind: 'web';
      readonly available: boolean;
      readonly start: BugReportState['start'];
    };

function subscribeReporterReady(onChange: () => void): () => void {
  window.addEventListener(CLOUD_REPORT_READY_EVENT, onChange);
  return () => window.removeEventListener(CLOUD_REPORT_READY_EVENT, onChange);
}

function readReporterReady(): boolean {
  const root = document.documentElement;
  return (
    root.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE) || root.hasAttribute(CLOUD_REPORT_READY_ATTRIBUTE)
  );
}

function readReporterReadyOnServer(): boolean {
  return false;
}

export function announceAppReporter(): () => void {
  const root = document.documentElement;
  root.setAttribute(CLOUD_REPORT_APP_ATTRIBUTE, '');
  window.dispatchEvent(new Event(CLOUD_REPORT_READY_EVENT));
  return () => {
    root.removeAttribute(CLOUD_REPORT_APP_ATTRIBUTE);
    window.dispatchEvent(new Event(CLOUD_REPORT_READY_EVENT));
  };
}

export function useReportBug(): ReportBug {
  const bugReport = useBugReport();
  const reporterReady = useSyncExternalStore(
    subscribeReporterReady,
    readReporterReady,
    readReporterReadyOnServer,
  );
  if (typeof window !== 'undefined' && window.okDesktop != null)
    return { kind: 'desktop', available: true, ...bugReport };
  return {
    kind: 'web',
    available: reporterReady,
    start(_origin, beforeOpen) {
      beforeOpen?.();
      void launchersLeft().then(() => requestCloudReport(window));
    },
  };
}
