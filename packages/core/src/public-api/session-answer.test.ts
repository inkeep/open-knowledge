import { describe, expect, test } from 'vitest';
import { publicApiAnswerEndsSession } from './session-answer.ts';

function answer(body: string, status = 401, type = 'application/json'): Response {
  return new Response(body, { status, headers: { 'content-type': type } });
}

const UNAUTHORIZED = JSON.stringify({
  code: 'UNAUTHORIZED',
  message: 'Unauthorized',
});

describe('publicApiAnswerEndsSession', () => {
  test('ends the session on an UNAUTHORIZED envelope that also carries keys it does not read', async () => {
    const earlier = JSON.stringify({
      defined: false,
      code: 'UNAUTHORIZED',
      message: 'Unauthorized',
      extra: 1,
    });
    await expect(publicApiAnswerEndsSession(answer(earlier))).resolves.toBe(true);
  });

  test("ends the session on the API's own UNAUTHORIZED envelope", async () => {
    await expect(publicApiAnswerEndsSession(answer(UNAUTHORIZED))).resolves.toBe(true);
    await expect(
      publicApiAnswerEndsSession(answer(UNAUTHORIZED, 401, 'application/json; charset=utf-8')),
    ).resolves.toBe(true);
  });

  test.each([
    ['another status', answer(UNAUTHORIZED, 403)],
    ['another code', answer(JSON.stringify({ code: 'FORBIDDEN', message: 'x' }))],
    ['no message', answer(JSON.stringify({ code: 'UNAUTHORIZED' }))],
    ['a problem document', answer(UNAUTHORIZED, 401, 'application/problem+json')],
    ['a sign-in page', answer('<html>Sign in</html>', 401, 'text/html')],
    ['a body that is not JSON', answer('Unauthorized')],
    ['a JSON array', answer('[]')],
  ])('keeps the session on %s', async (_name, response) => {
    await expect(publicApiAnswerEndsSession(response)).resolves.toBe(false);
  });

  test('keeps the session on an answer the request was redirected to', async () => {
    const response = answer(UNAUTHORIZED);
    Object.defineProperty(response, 'redirected', { value: true });
    await expect(publicApiAnswerEndsSession(response)).resolves.toBe(false);
  });

  test('leaves the body readable for the caller', async () => {
    const response = answer(UNAUTHORIZED);
    await publicApiAnswerEndsSession(response);
    await expect(response.json()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
