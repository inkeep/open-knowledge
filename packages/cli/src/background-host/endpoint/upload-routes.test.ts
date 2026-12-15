import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { uploadRouteOf } from './upload-routes.ts';

const BRAIN = randomUUID();
const UPLOAD = randomUUID();
const IMPORT = randomUUID();

describe('the two published upload routes', () => {
  test('match the usage read and a part upload by their method and their path in the form the file-transfer document publishes', () => {
    expect([
      uploadRouteOf('GET', `/v1/brains/${BRAIN}/uploads/usage`),
      uploadRouteOf('PUT', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1`),
    ]).toEqual(['usage', 'part']);
  });

  test.each([
    ['the import register route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}`],
    ['the import batch route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}/batches/1`],
    ['the import asset route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}/asset`],
    ['the import seal route', 'POST', `/v1/brains/${BRAIN}/imports/${IMPORT}/seal`],
    ['the import cancel route', 'DELETE', `/v1/brains/${BRAIN}/imports/${IMPORT}`],
    ['the usage read under another method', 'POST', `/v1/brains/${BRAIN}/uploads/usage`],
    ['a HEAD of the usage read', 'HEAD', `/v1/brains/${BRAIN}/uploads/usage`],
    ['a part upload under another method', 'POST', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1`],
    ['the earlier usage route', 'GET', `/brains/${BRAIN}/api/uploads/usage`],
    ['the earlier part route', 'PUT', `/brains/${BRAIN}/api/uploads/${UPLOAD}/parts/1`],
    [
      'the usage read under the workspace form',
      'GET',
      '/v1/workspaces/acme/brains/handbook/uploads/usage',
    ],
    ['the usage read with a segment more', 'GET', `/v1/brains/${BRAIN}/uploads/usage/more`],
    [
      'a part upload with a segment more',
      'PUT',
      `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1/more`,
    ],
    ['a part upload with a segment fewer', 'PUT', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts`],
    ['the usage read with an empty brain', 'GET', '/v1/brains//uploads/usage'],
    ['a part upload with an empty upload', 'PUT', `/v1/brains/${BRAIN}/uploads//parts/1`],
    [
      'a part upload with an empty part number',
      'PUT',
      `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/`,
    ],
  ])('do not match %s', (_name, method, path) => {
    expect(uploadRouteOf(method, path)).toBeUndefined();
  });
});
