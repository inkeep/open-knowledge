import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { getLogger } from '../desktop-logger.ts';
import { errnoCode } from '../errno-code.ts';

const PERSISTENT_ERRNO = new Set([
  'EACCES',
  'EISDIR',
  'ELOOP',
  'ENAMETOOLONG',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
  'EROFS',
]);

export function localPreviewFailure(
  error: unknown,
  operation: 'gateway' | 'start' | 'update',
): unknown {
  const code =
    error instanceof Error && !(error instanceof SlidePreviewError) ? errnoCode(error) : undefined;
  if (code === undefined) return error;
  const failure = new SlidePreviewError({ code: 'runtime' }, !PERSISTENT_ERRNO.has(code));
  failure.message = `Local slide preview ${operation} failed: ${code}`;
  failure.cause = error;
  getLogger('cloud-local-slides').warn(
    {
      event: 'cloud.slides.local.failed',
      operation,
      code,
      retryable: failure.retryable,
      err: error,
    },
    'Local slide preview failed',
  );
  return failure;
}
