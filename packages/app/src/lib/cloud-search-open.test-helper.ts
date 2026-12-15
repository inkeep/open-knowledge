import { CLOUD_SEARCH_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { onTestFinished } from 'vitest';

export function recordSearchOpens(steps: string[]): void {
  const record = (event: Event) => {
    steps.push(
      `search open: ${event instanceof CustomEvent ? event.detail?.surface : 'no detail'}`,
    );
  };
  window.addEventListener(CLOUD_SEARCH_OPEN_EVENT, record);
  onTestFinished(() => window.removeEventListener(CLOUD_SEARCH_OPEN_EVENT, record));
}
