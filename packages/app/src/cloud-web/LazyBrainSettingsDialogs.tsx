import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { LazyOverlay } from '@/components/LazySurface';
import { useDismissOnCloseRequest } from '@/components/ui/dismiss-on-close-request';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { closeBrainSettings, useRequestedBrainSettings } from './brain-settings-navigation';
import { shellBrainPath } from './shell-paths';
import { localBrainPath } from './this-computer-paths';

const CloudBrainSettingsDialog = lazyWithPreload(
  () => import('./SettingsPages').then((module) => ({ default: module.CloudBrainSettingsDialog })),
  { savedForOffline: true },
);

const LocalBrainSettingsDialog = lazyWithPreload(
  () =>
    import('./LocalBrainSettingsDialog').then((module) => ({
      default: module.LocalBrainSettingsDialog,
    })),
  { savedForOffline: true },
);

function BrainSettingsOverlay({
  brainPath,
  children,
}: {
  readonly brainPath: string;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const open = useRequestedBrainSettings(brainPath) !== null;
  const close = () => closeBrainSettings(router, brainPath);
  useWithholdEditorMenu(open);
  useDismissOnCloseRequest('settings', open, close);
  return (
    <LazyOverlay open={open} onDismiss={close}>
      {children}
    </LazyOverlay>
  );
}

export function LazyCloudBrainSettingsDialog({
  workspace,
  brain,
}: {
  readonly workspace: string;
  readonly brain: string;
}) {
  return (
    <BrainSettingsOverlay brainPath={shellBrainPath(workspace, brain)}>
      <CloudBrainSettingsDialog workspace={workspace} brain={brain} />
    </BrainSettingsOverlay>
  );
}

export function LazyLocalBrainSettingsDialog({ brainId }: { readonly brainId: DeviceBrainId }) {
  return (
    <BrainSettingsOverlay brainPath={localBrainPath(brainId)}>
      <LocalBrainSettingsDialog brainId={brainId} />
    </BrainSettingsOverlay>
  );
}
