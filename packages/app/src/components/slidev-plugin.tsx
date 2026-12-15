import type {
  SlidevPluginFailureReason,
  SlidevPluginReport,
  SlidevPluginSize,
  SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef } from 'react';
import { isSlidesHost } from '@/components/slides-host-gate';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { useSetting } from '@/settings/root/use-setting';

const SLIDEV_PLUGIN_STATUS_KEY = ['slidev-plugin-status'] as const;
const INSTALLING_POLL_MS = 1000;

function desktopSlides() {
  const slides = window.okDesktop?.slides;
  if (!slides) throw new Error('The desktop slides bridge is unavailable');
  return slides;
}

export function useSlidevPluginReport(enabled = true) {
  return useQuery<SlidevPluginReport>({
    queryKey: SLIDEV_PLUGIN_STATUS_KEY,
    enabled: enabled && isSlidesHost(),
    queryFn: () => desktopSlides().pluginStatus(),
    networkMode: 'always',
    refetchInterval: (query) =>
      query.state.data?.status.state === 'installing' ? INSTALLING_POLL_MS : false,
    meta: { diagnostic: 'slidev-plugin-status' },
  });
}

export function useSlidevPluginStatus(enabled = true): SlidevPluginStatus | undefined {
  return useSlidevPluginReport(enabled).data?.status;
}

export function useInstallSlidevPlugin(): () => void {
  const client = useQueryClient();
  const { mutate } = useMutation({
    mutationFn: () => desktopSlides().installPlugin(),
    networkMode: 'always',
    onSuccess: (report) => client.setQueryData(SLIDEV_PLUGIN_STATUS_KEY, report),
    meta: {
      failureReads: () => [SLIDEV_PLUGIN_STATUS_KEY],
      reportFailure: (error) => console.warn('[slidev-plugin] install request failed', error),
    },
  });
  return mutate;
}

export function SlidevPluginAutoInstall() {
  const wanted = useSetting('slides.enabled').answeredEntry?.value === true;
  const absent = useSlidevPluginStatus(wanted)?.state === 'absent';
  const install = useInstallSlidevPlugin();
  useEffect(() => {
    if (wanted && absent) install();
  }, [wanted, absent, install]);
  return null;
}

export function SlidevPluginSizeNote({ size }: { size: SlidevPluginSize }) {
  const { downloadMB, installedMB } = size;
  return (
    <Trans>
      Slidev downloads to this device while this plugin is on: about{' '}
      <span className="whitespace-nowrap">{downloadMB} MB</span>, using about{' '}
      <span className="whitespace-nowrap">{installedMB} MB</span> of disk.
    </Trans>
  );
}

function useFailureCopy(): Record<SlidevPluginFailureReason, string> {
  const { t } = useLingui();
  return {
    unsupported: t`Slidev isn't available for this device's operating system or processor.`,
    network: t`The Slidev download didn't finish. Check your internet connection, then retry.`,
    verify: t`The downloaded Slidev files didn't pass verification. Retry the download.`,
    internal: t`Slidev couldn't be installed on this device. Retry the download.`,
  };
}

type StatusButtonVariant = 'outline' | 'outline-mono';

function StatusLine({
  report,
  focusRegion,
  install,
  buttonVariant,
}: {
  report: SlidevPluginReport;
  focusRegion: () => void;
  install: () => void;
  buttonVariant: StatusButtonVariant;
}): ReactNode {
  const failureCopy = useFailureCopy();
  const { status, size } = report;
  const { downloadMB } = size;
  switch (status.state) {
    case 'absent':
      return null;
    case 'installing':
      return (
        <p className="flex items-center gap-2" data-testid="slidev-plugin-installing">
          <Spinner aria-hidden />
          <span>
            <Trans>
              Downloading Slidev (about <span className="whitespace-nowrap">{downloadMB} MB</span>)
            </Trans>
          </span>
        </p>
      );
    case 'ready':
      return (
        <p data-testid="slidev-plugin-ready">
          <Trans>Slidev is installed on this device.</Trans>
        </p>
      );
    case 'failed':
      return (
        <div className="flex flex-col items-start gap-2" data-testid="slidev-plugin-failed">
          <p className="text-destructive">{failureCopy[status.reason]}</p>
          {status.reason !== 'unsupported' && (
            <Button
              type="button"
              size="sm"
              variant={buttonVariant}
              onClick={() => {
                focusRegion();
                install();
              }}
            >
              <Trans>Retry download</Trans>
            </Button>
          )}
        </div>
      );
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

export function SlidevPluginInstallStatus({
  visible = true,
  announce = true,
}: {
  visible?: boolean;
  announce?: boolean;
}) {
  const report = useSlidevPluginReport();
  const region = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={region}
      tabIndex={-1}
      aria-live={announce ? 'polite' : undefined}
      className="outline-none"
    >
      {visible && (
        <SlidevPluginReportStatus
          report={report}
          focusRegion={() => region.current?.focus()}
          buttonVariant="outline"
        />
      )}
    </div>
  );
}

export function SlidevPluginReportStatus({
  report,
  focusRegion,
  buttonVariant,
}: {
  report: ReturnType<typeof useSlidevPluginReport>;
  focusRegion: () => void;
  buttonVariant: StatusButtonVariant;
}) {
  const install = useInstallSlidevPlugin();
  const unreachable = report.errorUpdateCount > 0 && report.data === undefined;
  return (
    <div className="text-sm text-muted-foreground">
      {unreachable && (
        <div className="flex flex-col items-start gap-2" data-testid="slidev-plugin-unreachable">
          <p className="text-destructive">
            <Trans>Couldn't check whether Slidev is installed.</Trans>
          </p>
          <Button
            type="button"
            size="sm"
            variant={buttonVariant}
            onClick={() => {
              focusRegion();
              void report.refetch();
            }}
          >
            <Trans>Check again</Trans>
          </Button>
        </div>
      )}
      {report.data && (
        <StatusLine
          report={report.data}
          focusRegion={focusRegion}
          install={install}
          buttonVariant={buttonVariant}
        />
      )}
    </div>
  );
}
