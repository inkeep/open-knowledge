import { describe, expect, it } from 'vitest';
import { reportedOutageFields } from './attempts.ts';

const pacing = { failures: 1, documents: 2, pacedUntil: 9_000, startedAt: 1_000, failedAt: 2_000 };

describe('reportedOutageFields', () => {
  it('stays silent below three failures on both the document and the run', () => {
    expect(
      reportedOutageFields({
        backoff: { failures: 2, retryAt: 5_000 },
        pacing: { ...pacing, failures: 2 },
      }),
    ).toBeNull();
  });

  it('reports once the document reaches three failures', () => {
    expect(reportedOutageFields({ backoff: { failures: 3, retryAt: 5_000 }, pacing })).toEqual({
      cause: 'archive-unavailable',
      failures: 3,
      retryAt: 5_000,
      runFailures: 1,
      runDocuments: 2,
      pacedUntil: 9_000,
      counted: false,
    });
  });

  it('reports once the shared run reaches three failures', () => {
    expect(
      reportedOutageFields({
        backoff: { failures: 1, retryAt: 5_000 },
        pacing: { ...pacing, failures: 3 },
      }),
    ).toEqual({
      cause: 'archive-unavailable',
      failures: 1,
      retryAt: 5_000,
      runFailures: 3,
      runDocuments: 2,
      pacedUntil: 9_000,
      counted: false,
    });
  });
});
