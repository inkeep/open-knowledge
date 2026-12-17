import '@/lib/zod-jitless';
import { sentryRootOptions } from './sentry';

import '@/lib/perf/scheduler-polyfill-shim';
import '@/lib/promise-with-resolvers-polyfill';

import { isCloudWebShell, isLauncherShell } from '@inkeep/openknowledge-core/launcher-shell';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { I18nProvider } from '@lingui/react';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { preloadCloudHome } from '@/cloud-web/remembered-landing';
import { installShellClients } from '@/cloud-web/shell-data';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { AcpHarnessAgentDetection } from '@/components/acp/AcpHarnessAgentDetection';
import { DocumentHostRoot, preloadDocumentHostApp } from '@/components/desktop-root-app';
import { sayFileDidNotOpen } from '@/components/file-tree-local-only';
import { LeaveRequestDialog } from '@/components/LeaveRequestDialog';
import { installCreationTimingUnloadHandler } from '@/components/launcher/creation-timing';
import { installCreationUnloadHandler } from '@/components/launcher/creation-watch';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { TooltipProvider } from '@/components/ui/tooltip';
import { startDisplayLockCrashKeyReporter } from '@/editor/display-lock-crash-key';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { toast } from '@/lib/toast';
import '@/lib/desktop-bridge-types';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { CancelledImportNotices } from '@/editor/image-upload/cancelled-import-notices';
import { installCloudUploadUnloadHandlers } from '@/editor/image-upload/cloud-upload-queue';
import { holdBrainAdmission } from '@/lib/brain-admission';
import {
  brainSessionSigningOut,
  getBrainSessionRevision,
  reportBrainAccountChanged,
  reportBrainSessionEnded,
  reportBrainSessionRestored,
  reportPageAccountChanged,
} from '@/lib/brain-session-ended';
import { installBrowserSaveShortcutGuard } from '@/lib/browser-save-shortcut';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { installCloudDiagnosticsAccountReset } from '@/lib/cloud-diagnostics-storage';
import { installCloudStartup } from '@/lib/cloud-startup';
import { installContactEmailStore } from '@/lib/contact-email-store';
import { installCrashInviteListener } from '@/lib/crash-invite-store';
import { recordPageBrainOpened } from '@/lib/data/opened-brains';
import { sweepPersistedResources } from '@/lib/data/persisted-resources';
import { queryClient } from '@/lib/data/query-client';
import { installEditHistoryMenuRoute } from '@/lib/file-op-shortcut';
import { i18n } from '@/lib/i18n';
import { installBugReportSendToasts } from '@/lib/install-bug-report-send-toasts';
import { installClientLogForwarder } from '@/lib/install-client-log-forwarder';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { installServerDriftListener } from '@/lib/install-server-drift-listener';
import { installLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-recorder';
import { installMcpConsentListener } from '@/lib/mcp-consent-store';
import { installOfflineAssetFallback } from '@/lib/offline-assets';
import {
  registerOfflineServiceWorker,
  saveEnteredBrainForOffline,
} from '@/lib/offline-service-worker';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';
import { initWebVitals } from '@/lib/perf';
import {
  installColdMountInstrumentation,
  shouldInstallColdMountInstrumentation,
} from '@/lib/perf/cold-mount-instrumentation';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import { installRelaunchStateBridge } from '@/lib/relaunch-store';
import { requestStoragePersistence } from '@/lib/request-storage-persistence';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { installThemeColorMeta } from '@/lib/theme-color-meta';
import { installUpdateNoticesBridge } from '@/lib/update-notices-store';
import { installWindowControlsReserve } from '@/lib/window-controls-reserve';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import './globals.css';

const desktopBridge = typeof window === 'undefined' ? undefined : window.okDesktop;
const desktopKind = desktopBridge?.windowKind ?? null;

const cloudWebShellPage =
  typeof document !== 'undefined' && desktopBridge === undefined && isCloudWebShell(document);

const CloudWebRoot = lazyWithPreload(() =>
  import('@/cloud-web/CloudWebRoot').then((mod) => ({ default: mod.CloudWebRoot })),
);

const DesktopWindowApp = lazyWithPreload(() =>
  import('@/cloud-web/desktop-window/desktop-window-app').then((mod) => ({
    default: mod.DesktopWindowApp,
  })),
);

const TerminalWindowPage = lazyWithPreload(() =>
  import('@/cloud-web/desktop-window/terminal-window-page').then((mod) => ({
    default: mod.TerminalWindowPage,
  })),
);

if (cloudWebShellPage) {
  installCloudStartup();
  installLocalDiagnosticRecorder(browserDeviceSettings.follow);
  void CloudWebRoot.preload();
  if (brainPathPrefix(window.location.pathname) !== null) void LazyEditorApp.preload();
} else if (desktopKind === null) {
  preloadDocumentHostApp({
    launcherShell: isLauncherShell(document),
    pathname: window.location.pathname,
    search: window.location.search,
  });
} else if (desktopKind === 'terminal') {
  void TerminalWindowPage.preload();
} else {
  void DesktopWindowApp.preload();
}

installClientFetchWrapper({
  onBrainUnauthorized: reportBrainSessionEnded,
  onBrainAccessRefused: holdBrainAdmission,
  onBrainEntered: cloudWebShellPage
    ? (brainPath) => {
        if (!brainSessionSigningOut()) saveEnteredBrainForOffline(brainPath);
      }
    : undefined,
  onBrainAuthorized: reportBrainSessionRestored,
  onBrainAccountChanged: () => reportBrainAccountChanged('project-request'),
  onPageAccountChanged: () => reportPageAccountChanged('account-request'),
  getBrainSessionRevision,
});

if (typeof document === 'undefined' || !isLauncherShell(document)) installClientLogForwarder();
installCloudUploadUnloadHandlers();
if (cloudWebShellPage) {
  installShellClients();
  if (window.location.pathname === '/') void preloadCloudHome().catch(() => undefined);
  installCreationUnloadHandler();
  installCreationTimingUnloadHandler();
}
if (desktopKind === null && !cloudWebShellPage && !isLauncherShell(document))
  recordPageBrainOpened();

sweepPersistedResources();
void requestStoragePersistence();
registerOfflineServiceWorker();
installOfflineAssetFallback();

if (shouldInstallColdMountInstrumentation()) {
  installColdMountInstrumentation();
}
if (import.meta.env.DEV || import.meta.env.MODE === 'test') {
  initWebVitals();
}

installUpdateNoticesBridge();

installContactEmailStore();

installCloudDiagnosticsAccountReset();

installBrowserSaveShortcutGuard();

if (typeof window !== 'undefined' && window.okDesktop !== undefined) {
  installPointerPositionTracker();
  installOwnLinkHandOffInThisPage(sayFileDidNotOpen);
  if (window.okDesktop.platform !== 'darwin') installWindowControlsReserve();
}

installRelaunchStateBridge();

if (typeof window !== 'undefined' && window.okDesktop === undefined) {
  installThemeColorMeta();
}

if (typeof window !== 'undefined') {
  installServerDriftListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined') {
  installMcpConsentListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined') {
  installOnboardingToastListener({ bridge: window.okDesktop });
  window.okDesktop?.spellcheck.onChangeProblem((message) =>
    toast.show({ title: message, tone: 'error' }),
  );
}

if (typeof window !== 'undefined') {
  installCrashInviteListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined' && window.okDesktop?.menu != null) {
  installEditHistoryMenuRoute(window.okDesktop.menu);
}

if (typeof window !== 'undefined') {
  installBugReportSendToasts({ bridge: window.okDesktop });
  if (window.okDesktop === undefined) installCloudBugReportSendToasts();
}

routeQueryFocusToReturns(focusManager);

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');

function pageRoot() {
  if (cloudWebShellPage)
    return (
      <AppErrorBoundary>
        <Suspense fallback={null}>
          <CloudWebRoot />
        </Suspense>
      </AppErrorBoundary>
    );
  if (desktopBridge === undefined || desktopKind === null)
    return (
      <DocumentHostRoot
        launcherShell={isLauncherShell(document)}
        pathname={window.location.pathname}
        search={window.location.search}
      />
    );
  return (
    <AppErrorBoundary>
      <Suspense fallback={null}>
        {desktopKind === 'terminal' ? <TerminalWindowPage /> : <DesktopWindowApp />}
      </Suspense>
    </AppErrorBoundary>
  );
}

startDisplayLockCrashKeyReporter({ root: document });

createRoot(root, sentryRootOptions).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <AcpHarnessAgentDetection />
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          storageKey="ok-theme-v1"
        >
          <TooltipProvider>
            <BaseTooltipProvider>
              {pageRoot()}
              <BaseToaster />
              <LeaveRequestDialog />
              <CancelledImportNotices />
            </BaseTooltipProvider>
          </TooltipProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
);
