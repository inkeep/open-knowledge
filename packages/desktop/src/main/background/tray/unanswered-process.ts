import {
  type BackgroundHostPaths,
  inspectGatewayDiscovery,
  isProcessAlive,
} from '@inkeep/openknowledge-core/server';

export function unansweredProcessPid(
  paths: Pick<BackgroundHostPaths, 'home' | 'discoveryPath' | 'tokenPath'>,
  alive: (pid: number) => boolean = isProcessAlive,
): number | null {
  const listed = inspectGatewayDiscovery(paths);
  const pid =
    listed.kind === 'host' && listed.discovery.draining !== true
      ? listed.discovery.pid
      : listed.kind === 'too-new'
        ? listed.pid
        : null;
  return pid !== null && alive(pid) ? pid : null;
}
