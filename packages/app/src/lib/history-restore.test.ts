import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { restoreOutcomeOf } from '@/lib/history-restore';

function problem(status: number, type: string, title: string): Response {
  return Response.json(
    { type, title, status },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}

describe('the outcome of a history restore request', () => {
  test('an accepted restore that answered is restored', async () => {
    expect(await restoreOutcomeOf({ response: Response.json({ ok: true }) })).toEqual({
      kind: 'restored',
    });
  });

  test('a refusal the server answered keeps its sentence and stays a refusal', async () => {
    expect(
      await restoreOutcomeOf({
        response: problem(410, 'urn:openknowledge:error:version-unreadable', 'Gone'),
      }),
    ).toEqual({
      kind: 'refused',
      detail: 'This version can no longer be read.',
      refusal: 'unreadable',
    });
  });

  test.each([
    ['history that cannot be reached', 503, 'urn:openknowledge:error:history-unavailable'],
    ['a page that is not open', 409, 'urn:openknowledge:error:document-not-open'],
    ['an operation the host does not offer', 501, 'urn:openknowledge:error:feature-disabled'],
  ] as const)('a refusal for %s stays a refusal', async (_name, status, type) => {
    expect(await restoreOutcomeOf({ response: problem(status, type, 'Refused') })).toEqual(
      expect.objectContaining({ kind: 'refused' }),
    );
  });

  test('a restore whose answer failed after it committed is restored, not refused', async () => {
    expect(
      await restoreOutcomeOf({
        response: Response.json(
          {
            type: 'urn:openknowledge:error:storage-error',
            title: 'Storage error',
            status: 503,
            committed: true,
          },
          { status: 503, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      }),
    ).toEqual({ kind: 'restored' });
  });

  test.each([
    ['the Cloud connection was unavailable', 'offline'],
    [
      "the desktop app's background process was unavailable",
      'The desktop app’s background process is not available, so the request was not sent.',
    ],
  ])('a request refused before it left because %s never wrote', async (_name, message) => {
    expect(await restoreOutcomeOf({ error: publicApiCallNotSent(new Error(message)) })).toEqual({
      kind: 'not-sent',
    });
  });

  test.each([
    ['a gateway that gave up waiting', { response: problem(504, 'urn:x', 'Gateway Timeout') }],
    ['a request timeout', { response: problem(408, 'urn:x', 'Request Timeout') }],
    ['a server error', { response: problem(500, 'urn:x', 'Internal Server Error') }],
    ['a dropped connection after sending', { error: new TypeError('Failed to fetch') }],
    ['a wait abandoned after sending', { error: new DOMException('aborted', 'AbortError') }],
    ['an error the Cloud adapter does not recognize', { error: new Error('unreadable answer') }],
  ] as const)('%s leaves the restore unconfirmed', async (_name, result) => {
    expect(await restoreOutcomeOf(result)).toEqual({ kind: 'unconfirmed' });
  });
});
