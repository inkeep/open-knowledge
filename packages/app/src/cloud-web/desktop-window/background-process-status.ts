import {
  type BackgroundHostStatus,
  backgroundStateOf,
} from '@inkeep/openknowledge-core/desktop-bridge';

export function backgroundProcessNeedsYou(status: BackgroundHostStatus | null): boolean {
  return status !== null && backgroundStateOf(status) === 'needs-you';
}

export function backgroundProcessRunning(status: BackgroundHostStatus | null): boolean {
  return status !== null && backgroundStateOf(status) === 'running';
}
