import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { destinationDeepLink } from './window-destination.ts';

describe('the go-to message a window receives', () => {
  test('a document goes by its file path, keeps its heading and names the cloud project it belongs to', () => {
    expect(
      destinationDeepLink(
        { path: storedDocumentPath('nested/launch.mdx'), anchor: 'gates' },
        'https://ok.example/projects/p',
      ),
    ).toEqual({
      kind: 'doc',
      path: 'nested/launch.mdx',
      anchor: 'gates',
      cloudProjectUrl: 'https://ok.example/projects/p',
    });
    expect(destinationDeepLink({ path: storedDocumentPath('plain.md') })).toEqual({
      kind: 'doc',
      path: 'plain.md',
    });
  });

  test('a comment thread opens the thread', () => {
    expect(destinationDeepLink({ thread: 'thread-7' })).toEqual({
      kind: 'thread',
      thread: 'thread-7',
    });
  });

  test('an agent session opens that session, in a local or a cloud window', () => {
    expect(destinationDeepLink({ agentSession: 'session-3' })).toEqual({
      kind: 'agent-session',
      agentSession: 'session-3',
    });
    expect(
      destinationDeepLink({ agentSession: 'session-3' }, 'https://ok.example/projects/p'),
    ).toEqual({
      kind: 'agent-session',
      agentSession: 'session-3',
      cloudProjectUrl: 'https://ok.example/projects/p',
    });
  });
});
