import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { useRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { LazyOverlay } from '@/components/LazySurface';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { useWithholdEditorMenu } from '@/lib/view-menu-state-store';
import { closeBrainSettings, useRequestedBrainSettings } from './brain-settings-navigation';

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

function BrainSettingsOverlay({ children }: { readonly children: ReactNode }) {
  const router = useRouter();
  const open = useRequestedBrainSettings() !== null;
  useWithholdEditorMenu(open);
  return (
    <LazyOverlay open={open} onDismiss={() => closeBrainSettings(router)}>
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
    <BrainSettingsOverlay>
      <CloudBrainSettingsDialog workspace={workspace} brain={brain} />
    </BrainSettingsOverlay>
  );
}

export function LazyLocalBrainSettingsDialog({ brainId }: { readonly brainId: DeviceBrainId }) {
  return (
    <BrainSettingsOverlay>
      <LocalBrainSettingsDialog brainId={brainId} />
    </BrainSettingsOverlay>
  );
}
