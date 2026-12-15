import type {
  BackgroundHostStatus,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { BackgroundHostStatusMember } from '@/lib/data/clients/background-process-state';

export function windowBackgroundHost(bridge: OkDesktopBridge): BackgroundHostStatusMember {
  const { backgroundHost } = bridge.cloud;
  if (backgroundHost === undefined)
    throw new Error('This desktop window was given no background process.');
  return backgroundHost;
}

export function startBackgroundProcess(
  bridge: OkDesktopBridge,
): Promise<BackgroundHostStatus | null> {
  const { backgroundHost } = bridge.cloud;
  if (backgroundHost === undefined)
    throw new Error('This desktop window was given no background process.');
  return backgroundHost.start();
}
