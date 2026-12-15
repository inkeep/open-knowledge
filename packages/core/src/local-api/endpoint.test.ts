import { describe, expect, test } from 'vitest';
import { isLocalEndpointRelayPath } from './endpoint.ts';

const BRAIN = '1f0e2d3c-4b5a-4968-8776-655443322110';

describe('the Cloud collaboration paths the relay carries', () => {
  test.each([
    `/brains/${BRAIN}/collab`,
    `/v1/brains/${BRAIN}/collab`,
    '/brains/brn_0123456789abcdef/collab',
  ])('%s is carried', (path) => {
    expect(isLocalEndpointRelayPath(path)).toBe(true);
  });

  test.each([
    `/projects/${BRAIN}/collab`,
    `/brains/${BRAIN}`,
    `/brains/${BRAIN}/collab/more`,
    `/brains/${BRAIN}/collab/`,
    '/brains//collab',
    `/workspaces/${BRAIN}/collab`,
    `/v1/projects/${BRAIN}/collab`,
    `/v1/brains/${BRAIN}`,
    `/v1/brains/${BRAIN}/documents`,
    '/v1/me',
    '/v1/local/events',
    `//127.0.0.1:9/brains/${BRAIN}/collab`,
    '/collab',
    '',
  ])('%s is not carried', (path) => {
    expect(isLocalEndpointRelayPath(path)).toBe(false);
  });
});
