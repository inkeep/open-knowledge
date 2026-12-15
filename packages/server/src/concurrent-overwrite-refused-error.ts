import { stripDocExtension } from './doc-extensions.ts';
import { incrementConcurrentOverwriteRefused } from './metrics.ts';
import { getLogger } from './runtime-logger.ts';

export const CONCURRENT_OVERWRITE_REFUSED_TYPE =
  'urn:openknowledge:error:concurrent-overwrite-refused';
export const CONCURRENT_OVERWRITE_REFUSED_TITLE = 'Concurrent overwrite refused.';
export const CONCURRENT_OVERWRITE_REFUSED_DETAIL =
  'Another writer changed this document recently. Wait a few seconds and retry.';
export const CONCURRENT_OVERWRITE_REFUSED_DETAIL_WITH_POSITIONS = `${CONCURRENT_OVERWRITE_REFUSED_DETAIL} An append or prepend is not refused.`;

export const CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS = 3;

export class ConcurrentOverwriteRefusedError extends Error {
  readonly file: string;
  override readonly name = 'ConcurrentOverwriteRefusedError' as const;

  constructor(file: string) {
    super(`Concurrent overwrite refused for ${file}`);
    this.file = file;
  }
}

const loggedRefusals = new WeakSet<ConcurrentOverwriteRefusedError>();

export function logConcurrentOverwriteRefusal(
  error: ConcurrentOverwriteRefusedError,
  handler: string,
): void {
  if (loggedRefusals.has(error)) return;
  loggedRefusals.add(error);
  incrementConcurrentOverwriteRefused();
  getLogger('agent-write').warn(
    {
      event: 'concurrent-overwrite-write-refused',
      handler,
      'doc.name': stripDocExtension(error.file),
    },
    'concurrent replace refused before mutation',
  );
}
