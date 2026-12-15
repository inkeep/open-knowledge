import { describe, expect, test } from 'vitest';
import { rereadWhenListChanged } from './reread-changed-list';
import { ResourceError } from './resource-error';

function failure(status: number): ResourceError {
  return new ResourceError('The list failed.', { status, source: 'response' });
}

describe('rereadWhenListChanged', () => {
  test('reads the whole list again when a read answers 412', async () => {
    const answers = [failure(412), 'second read'];
    let reads = 0;
    const read = async () => {
      const answer = answers[reads++];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    expect(await rereadWhenListChanged(read)).toBe('second read');
    expect(reads).toBe(2);
  });

  test('stops after two rereads of a list that keeps changing', async () => {
    let reads = 0;
    await expect(
      rereadWhenListChanged(async () => {
        reads += 1;
        throw failure(412);
      }),
    ).rejects.toMatchObject({ status: 412 });
    expect(reads).toBe(3);
  });

  test('does not read again after a failure other than 412', async () => {
    let reads = 0;
    await expect(
      rereadWhenListChanged(async () => {
        reads += 1;
        throw failure(503);
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(reads).toBe(1);
  });

  test('does not read again once the caller stopped waiting', async () => {
    let reads = 0;
    await expect(
      rereadWhenListChanged(async () => {
        reads += 1;
        throw failure(412);
      }, AbortSignal.abort()),
    ).rejects.toMatchObject({ status: 412 });
    expect(reads).toBe(1);
  });
});
