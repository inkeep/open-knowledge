import { describe, expect, test } from 'vitest';
import { readStartBrainServerReply, StartBrainServerRequestSchema } from './brain-server.ts';

const ready = {
  kind: 'ready',
  outcome: 'started',
  storage: 'folder',
  folder: '/work/notes',
  lockDir: '/state/folders/abc/.openknowledge/local',
  projectId: '6f1c2a9e-3b7d-4c5e-9a1f-2d3e4f5a6b7c',
  server: {
    pid: 4242,
    port: 51234,
    url: 'http://127.0.0.1:51234',
    apiOrigin: 'http://127.0.0.1:51234',
    collabUrl: 'ws://127.0.0.1:51234/collab',
    startedAt: '2026-11-12T04:00:00.000Z',
    kind: 'interactive',
    channel: 'cloud',
    capabilities: ['http', 'ws', 'ui'],
    runtimeVersion: '1.2.3',
    protocolVersion: 7,
  },
  waitedMs: 812,
} as const;

describe('reading a start-project-server reply', () => {
  test('a ready reply keeps every lock fact a window reads', () => {
    expect(readStartBrainServerReply(ready)).toEqual(ready);
  });

  test('a failure kind this build knows keeps its typed fields', () => {
    const reply = {
      kind: 'failed',
      failure: {
        kind: 'other-channel-holder',
        message: 'OpenKnowledge Dev is serving this brain.',
        holderPid: 777,
        holderChannel: 'dev',
        holderKind: 'interactive',
        selfChannel: 'cloud',
      },
    };
    expect(readStartBrainServerReply(reply)).toEqual(reply);
  });

  test('facts a newer background process adds are left out, not refused', () => {
    expect(
      readStartBrainServerReply({
        ...ready,
        warmedPages: 12,
        server: { ...ready.server, region: 'local' },
      }),
    ).toEqual(ready);
    const failure = {
      kind: 'older-server-stopping',
      message: 'An older server for notes is still shutting down. Try again shortly.',
      holderPid: 777,
    } as const;
    expect(
      readStartBrainServerReply({
        kind: 'failed',
        failure: { ...failure, stoppingSinceMs: 4000 },
      }),
    ).toEqual({ kind: 'failed', failure });
  });

  test('a known failure kind with a broken payload is refused', () => {
    expect(() =>
      readStartBrainServerReply({
        kind: 'failed',
        failure: { kind: 'project-database-missing', message: 'missing' },
      }),
    ).toThrow();
  });

  test('a reply that is neither ready nor failed is refused', () => {
    expect(() => readStartBrainServerReply({ kind: 'queued' })).toThrow();
  });
});

describe('the start-project-server contract', () => {
  test('a folder start accepts a trimmed initial name and refuses an oversized one', () => {
    const request = {
      mode: 'start-or-reuse',
      waiterId: 'new-brain',
      serverOptions: { terminalAuthAvailable: false },
    };
    const target = { kind: 'folder', folder: ready.folder };
    expect(StartBrainServerRequestSchema.parse({ ...request, target }).target).toEqual(target);
    expect(
      StartBrainServerRequestSchema.parse({
        ...request,
        target: { ...target, initialName: '  Q4: Plan  ' },
      }).target,
    ).toEqual({ ...target, initialName: 'Q4: Plan' });
    expect(
      StartBrainServerRequestSchema.safeParse({
        ...request,
        target: { ...target, initialName: 'a'.repeat(121) },
      }).success,
    ).toBe(false);
  });

  test('a relative folder is refused at the boundary', () => {
    expect(
      StartBrainServerRequestSchema.safeParse({
        mode: 'start-or-reuse',
        waiterId: 'window-1',
        target: { kind: 'folder', folder: 'notes' },
        serverOptions: { reactShellDistDir: '/app/renderer', terminalAuthAvailable: false },
      }).success,
    ).toBe(false);
  });
});
