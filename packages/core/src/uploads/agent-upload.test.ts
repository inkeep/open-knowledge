import { describe, expect, test } from 'vitest';
import {
  agentUploadIdempotencyKey,
  agentUploadReplayStep,
  isUploadRequestPageHash,
  parseUploadRequestPageHash,
  uploadRequestPageHash,
} from './agent-upload.ts';

const SHA = 'a'.repeat(64);

describe('the upload-request page hash', () => {
  test('carries the request id and, when given, the suggested folder and name', () => {
    const hash = uploadRequestPageHash({
      requestId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      folder: 'docs/img',
      name: 'my diagram&v2.png',
    });
    expect(hash.startsWith('#')).toBe(true);
    expect(Object.fromEntries(new URLSearchParams(hash.slice(1)))).toEqual({
      'upload-request': '7c9e6679-7425-40de-944b-e07fc1f90ae7',
      folder: 'docs/img',
      name: 'my diagram&v2.png',
    });
  });

  test('names only the request when no folder or name is suggested', () => {
    expect(uploadRequestPageHash({ requestId: 'r1' })).toBe('#upload-request=r1');
  });

  test('carries the name of the client that asked', () => {
    const hash = uploadRequestPageHash({ requestId: 'r1', client: 'Claude Code' });
    expect(new URLSearchParams(hash.slice(1)).get('client')).toBe('Claude Code');
  });
});

describe('reading an upload-request page hash', () => {
  const requestId = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

  test('reads back every field the link was built with', () => {
    const page = { requestId, folder: 'docs/img', name: 'my diagram&v2.png', client: 'Claude' };
    expect(parseUploadRequestPageHash(uploadRequestPageHash(page))).toEqual(page);
  });

  test('reads a link that names only the request', () => {
    expect(parseUploadRequestPageHash(`#upload-request=${requestId}`)).toEqual({ requestId });
  });

  test.each([
    ['a document hash', '#/notes/plan'],
    ['an empty hash', ''],
    ['another dialog', '#settings'],
  ])('ignores %s', (_label, hash) => {
    expect(isUploadRequestPageHash(hash)).toBe(false);
    expect(parseUploadRequestPageHash(hash)).toBeUndefined();
  });

  test.each([
    ['a truncated request id', `#upload-request=${requestId.slice(0, 20)}`],
    ['an empty request id', '#upload-request='],
    ['a request id that is not a uuid', '#upload-request=r1&folder=docs'],
  ])('recognizes but does not read %s', (_label, hash) => {
    expect(isUploadRequestPageHash(hash)).toBe(true);
    expect(parseUploadRequestPageHash(hash)).toBeUndefined();
  });

  test('drops blank fields and trims the ones it keeps', () => {
    expect(
      parseUploadRequestPageHash(
        `#upload-request=${requestId}&folder=%20&name=%20photo.jpg%20&client=`,
      ),
    ).toEqual({ requestId, name: 'photo.jpg' });
  });

  test('shortens a client name too long to show', () => {
    const page = parseUploadRequestPageHash(
      uploadRequestPageHash({ requestId, client: 'x'.repeat(500) }),
    );
    expect(page?.client?.length).toBeLessThanOrEqual(80);
  });
});

describe('the agent upload idempotency key', () => {
  const target = { name: 'chart.png', sha256: SHA, folder: 'img' };

  test('is the same for the same file, name and destination', async () => {
    expect(await agentUploadIdempotencyKey(target)).toBe(
      await agentUploadIdempotencyKey({ ...target }),
    );
  });

  test.each([
    ['name', { name: 'other.png' }],
    ['bytes', { sha256: 'b'.repeat(64) }],
    ['folder', { folder: 'elsewhere' }],
    ['parent page', { parentDocName: 'notes/plan' }],
    ['placement', { placement: 'parent_dir' as const }],
  ])('changes with the %s', async (_label, change) => {
    expect(await agentUploadIdempotencyKey({ ...target, ...change })).not.toBe(
      await agentUploadIdempotencyKey(target),
    );
  });

  test.each([
    [
      { name: 'chart.png', sha256: SHA, folder: 'img' },
      'agent-451c32ffb93e449d7be8c90e5d547b32bc2e0fbb5ab79a91362e5aae44478474',
    ],
    [
      { name: 'chart.png', sha256: SHA },
      'agent-582979786cbe1f31714c09475e3e14e45d15c7221a756cfe34b2cb9564aff3df',
    ],
    [
      {
        name: 'clip.mp4',
        sha256: SHA,
        parentDocName: 'notes/plan',
        placement: 'parent_dir' as const,
      },
      'agent-78da7ed9ff7e5a12d1916433364c78b7a0902945e87800a8ed94b224713f9b39',
    ],
  ])('keeps the key released clients computed for %j', async (identity, key) => {
    expect(await agentUploadIdempotencyKey(identity)).toBe(key);
  });

  test('keeps the key an earlier release derived from the kebab-case placement', async () => {
    expect(
      await agentUploadIdempotencyKey({
        ...target,
        parentDocName: 'notes/plan',
        placement: 'parent_dir',
      }),
    ).toBe('agent-ed2f580cb0d6ff480014a28398fb6e9bc0fb474ea353c55b841447662ebf50b8');
  });

  test('fits the idempotency key limit', async () => {
    expect((await agentUploadIdempotencyKey(target)).length).toBeLessThanOrEqual(200);
  });
});

describe('the step after a replayed agent upload', () => {
  test.each([
    ['not-found', 'next'],
    ['incomplete', 'next'],
    ['discarded', 'next'],
    ['uploading', 'resume'],
    ['complete', 'complete'],
    ['paused', 'next'],
  ] as const)('answers a %s upload with %s', (state, step) => {
    expect(agentUploadReplayStep(state)).toBe(step);
  });
});
