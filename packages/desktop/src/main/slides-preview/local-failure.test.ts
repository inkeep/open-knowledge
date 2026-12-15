import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../desktop-logger.ts';
import { localPreviewFailure } from './local-failure.ts';

const errno = (code: string) => Object.assign(new Error('local failure'), { code });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('local preview failure classification', () => {
  it.each(['EADDRINUSE', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOSPC', 'EIO', 'ETIMEDOUT'])(
    'treats %s, which is not known to persist, as a retryable runtime failure',
    (code) => {
      expect(localPreviewFailure(errno(code), 'start')).toMatchObject({
        message: `Local slide preview start failed: ${code}`,
        retryable: true,
        diagnostic: { code: 'runtime' },
      });
    },
  );

  it.each(['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'EROFS'])(
    'treats a persistent %s as a non-retryable runtime failure and logs its code',
    (code) => {
      const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
      const cause = errno(code);
      const failure = localPreviewFailure(cause, 'update');
      expect(failure).toMatchObject({
        message: `Local slide preview update failed: ${code}`,
        retryable: false,
        diagnostic: { code: 'runtime' },
        cause,
      });
      expect(logged.mock.calls.at(-1)?.[0]).toMatchObject({
        event: 'cloud.slides.local.failed',
        operation: 'update',
        code,
        retryable: false,
      });
    },
  );

  it.each([
    ['a preview refusal', new SlidePreviewError({ code: 'syntax', line: 2 }, false)],
    ['an error without a code', new Error('plain')],
    ['a thrown value that is not an error', { code: 'EBUSY' }],
  ])('passes %s through unchanged', (_name, error) => {
    expect(localPreviewFailure(error, 'gateway')).toBe(error);
  });
});
