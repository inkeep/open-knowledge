import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { isUploadPartRoute } from './upload-routes.ts';

const BRAIN = randomUUID();
const UPLOAD = randomUUID();
const IMPORT = randomUUID();

describe('the published upload part route', () => {
  test('matches a part upload by its method and its path in the form the file-transfer document publishes', () => {
    expect(isUploadPartRoute('PUT', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1`)).toBe(true);
  });

  test.each([
    ['the import register route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}`],
    ['the import batch route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}/batches/1`],
    ['the import asset route', 'PUT', `/v1/brains/${BRAIN}/imports/${IMPORT}/asset`],
    ['the import seal route', 'POST', `/v1/brains/${BRAIN}/imports/${IMPORT}/seal`],
    ['the import cancel route', 'DELETE', `/v1/brains/${BRAIN}/imports/${IMPORT}`],
    ['the removed upload usage read', 'GET', `/v1/brains/${BRAIN}/uploads/usage`],
    ['a part upload under another method', 'POST', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1`],
    ['the earlier part route', 'PUT', `/brains/${BRAIN}/api/uploads/${UPLOAD}/parts/1`],
    [
      'a part upload under the workspace form',
      'PUT',
      `/v1/workspaces/acme/brains/handbook/uploads/${UPLOAD}/parts/1`,
    ],
    [
      'a part upload with a segment more',
      'PUT',
      `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/1/more`,
    ],
    ['a part upload with a segment fewer', 'PUT', `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts`],
    ['a part upload with an empty brain', 'PUT', `/v1/brains//uploads/${UPLOAD}/parts/1`],
    ['a part upload with an empty upload', 'PUT', `/v1/brains/${BRAIN}/uploads//parts/1`],
    [
      'a part upload with an empty part number',
      'PUT',
      `/v1/brains/${BRAIN}/uploads/${UPLOAD}/parts/`,
    ],
  ])('do not match %s', (_name, method, path) => {
    expect(isUploadPartRoute(method, path)).toBe(false);
  });
});
