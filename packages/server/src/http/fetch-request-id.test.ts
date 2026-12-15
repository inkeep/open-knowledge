import { expect, test } from 'vitest';
import { fetchRequestWithId, REQUEST_ID_HEADER } from './fetch-request-id.ts';

test.each(['manual', 'error', 'follow'] as const)(
  'stamping a request id keeps the request redirect mode %s',
  (redirect) => {
    const stamped = fetchRequestWithId(
      new Request('https://brain.test/v1/brains/b/assets/download?path=a.png', { redirect }),
      'stamped-1',
    );
    expect({
      redirect: stamped.redirect,
      requestId: stamped.headers.get(REQUEST_ID_HEADER),
      url: stamped.url,
    }).toEqual({
      redirect,
      requestId: 'stamped-1',
      url: 'https://brain.test/v1/brains/b/assets/download?path=a.png',
    });
  },
);
