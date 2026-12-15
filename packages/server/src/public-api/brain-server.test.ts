import { expect, test } from 'vitest';
import { brainServerOf } from './brain-server.ts';

test('a server with no keep-alive, editor open limit, upload limits or trash answers each as null', () => {
  expect(
    brainServerOf({
      serverInstanceId: 'server-1',
      runtimeVersion: '0.0.0-unknown',
      comments: false,
      search: false,
      uploads: false,
      uploadLimits: undefined,
      trashRetentionDays: undefined,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
      collaborationKeepAlive: undefined,
      editorOpenByteLimit: null,
    }),
  ).toMatchObject({
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
    uploadLimits: null,
    trashRetentionDays: null,
  });
});
