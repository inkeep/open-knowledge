import { type ReactElement, Suspense } from 'react';
import { DesktopWindowDialogs } from '@/cloud-web/desktop-window/DesktopWindowDialogs';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { SetupLoading } from '@/components/setup/SetupShell';
import { WelcomeApp } from '@/components/welcome/WelcomeApp';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { PersonalAppearance } from '@/settings/root/PersonalAppearance';
import {
  type DocumentLocation,
  deriveDocumentHost,
  type LauncherPage,
} from './document-host-state';

const InvitationApp = lazyWithPreload(() =>
  Promise.all([
    import('@/cloud-web/launcher-web-clients'),
    import('@/components/invitation/InvitationApp'),
  ]).then(([, mod]) => ({ default: mod.InvitationApp })),
);

const FileInvitationApp = lazyWithPreload(() =>
  Promise.all([
    import('@/cloud-web/launcher-web-clients'),
    import('@/components/invitation/FileInvitationApp'),
  ]).then(([, mod]) => ({ default: mod.FileInvitationApp })),
);

const LauncherSetupWorkspaceApp = lazyWithPreload(() =>
  Promise.all([
    import('@/cloud-web/launcher-web-clients'),
    import('@/components/setup/SetupWorkspaceApp'),
  ]).then(([, mod]) => ({ default: mod.LauncherSetupWorkspaceApp })),
);

const TerminalWindowApp = lazyWithPreload(() =>
  import('@/components/TerminalWindowApp').then((mod) => ({ default: mod.TerminalWindowApp })),
);

function launcherApp(page: LauncherPage): ReactElement {
  switch (page.kind) {
    case 'setup':
      return (
        <Suspense fallback={<SetupLoading />}>
          <LauncherSetupWorkspaceApp />
        </Suspense>
      );
    case 'file-invitation':
      return (
        <Suspense fallback={null}>
          <FileInvitationApp link={page.link} />
        </Suspense>
      );
    case 'invitation':
      return (
        <Suspense fallback={null}>
          <InvitationApp invitationId={page.invitationId} />
        </Suspense>
      );
    case 'welcome':
      return <WelcomeApp />;
  }
}

export function preloadDocumentHostApp(location: DocumentLocation): void {
  if (deriveDocumentHost(location).kind === 'app') void LazyEditorApp.preload();
}

function documentHostApp(location: DocumentLocation): ReactElement {
  const host = deriveDocumentHost(location);
  if (host.kind === 'launcher') return launcherApp(host.page);
  return (
    <>
      <PersonalAppearance />
      <Suspense fallback={null}>
        <LazyEditorApp />
      </Suspense>
    </>
  );
}

export function DocumentHostRoot(location: DocumentLocation) {
  return (
    <>
      <AppErrorBoundary>{documentHostApp(location)}</AppErrorBoundary>
      <BrainAccountRecoveryDialog />
    </>
  );
}

export function TerminalWindowRoot({ bridge }: { bridge: OkDesktopBridge }) {
  return (
    <>
      <AppErrorBoundary>
        <Suspense fallback={null}>
          <TerminalWindowApp bridge={bridge} />
        </Suspense>
      </AppErrorBoundary>
      <BrainAccountRecoveryDialog />
      <DesktopWindowDialogs bridge={bridge} />
    </>
  );
}
