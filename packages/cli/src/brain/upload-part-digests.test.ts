import { expect, test } from 'vitest';
import { uploadIdempotencyKey } from './upload-part-digests.ts';

const SHA = 'a'.repeat(64);
const identity = { name: 'clip.mp4', sha256: SHA, folder: 'videos' };

test.each([
  [
    'a whole file',
    undefined,
    'agent-a1fd58beafb27ea1ae5d29dd154267a02a4fd891ef0ba13bb8fb889cf753f758',
  ],
  [
    'a file sent in parts',
    ['b'.repeat(64), 'c'.repeat(64)],
    'agent-a1fd58beafb27ea1ae5d29dd154267a02a4fd891ef0ba13bb8fb889cf753f758-a309d3d80f49e8cf0f8063138c73041f951231460d046a0a92731c479c01b128',
  ],
])(
  'the upload idempotency key for %s is the one released clients computed',
  async (_label, parts, key) => {
    expect(await uploadIdempotencyKey(identity, parts)).toBe(key);
  },
);
