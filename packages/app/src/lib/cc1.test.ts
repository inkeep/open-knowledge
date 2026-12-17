import { describe, expect, test, vi } from 'vitest';
import {
  CC1_CHANNEL_DISK_ACK,
  CC1_CONTRACT_VERSION,
  dispatchCC1Stateless,
  parseCC1DerivedView,
  parseCC1DiskAck,
} from './cc1';

describe('parseCC1DerivedView', () => {
  test('parses a valid files signal', () => {
    expect(
      parseCC1DerivedView(JSON.stringify({ v: CC1_CONTRACT_VERSION, ch: 'files', seq: 3 })),
    ).toEqual({
      v: CC1_CONTRACT_VERSION,
      ch: 'files',
      seq: 3,
    });
  });

  test('returns null for malformed JSON', () => {
    expect(parseCC1DerivedView('{')).toBeNull();
  });

  test('returns null for unknown contract versions', () => {
    expect(parseCC1DerivedView(JSON.stringify({ v: 2, ch: 'files', seq: 1 }))).toBeNull();
  });

  test('returns null for invalid payload shapes', () => {
    expect(
      parseCC1DerivedView(JSON.stringify({ v: CC1_CONTRACT_VERSION, ch: 1, seq: 1 })),
    ).toBeNull();
    expect(
      parseCC1DerivedView(JSON.stringify({ v: CC1_CONTRACT_VERSION, ch: 'files', seq: '1' })),
    ).toBeNull();
  });
});

describe('parseCC1DiskAck', () => {
  const validBase64 = Buffer.from(new Uint8Array([0xde, 0xad, 0xbe, 0xef])).toString('base64');

  test('parses a valid disk-ack and decodes sv to Uint8Array', () => {
    const result = parseCC1DiskAck(
      JSON.stringify({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_DISK_ACK,
        seq: 1,
        docName: 'notes/intro',
        sv: validBase64,
      }),
    );
    if (result === null) throw new Error('expected parsed disk-ack');
    expect(result.documentPath).toBe('notes/intro');
    expect(result.sv).toBeInstanceOf(Uint8Array);
    expect(Array.from(result.sv)).toEqual([0xde, 0xad, 0xbe, 0xef]);
  });

  test('returns null on malformed base64 in sv (does NOT throw)', () => {
    const malformed = JSON.stringify({
      v: CC1_CONTRACT_VERSION,
      ch: CC1_CHANNEL_DISK_ACK,
      seq: 1,
      docName: 'notes/intro',
      sv: 'not-valid-base64!!!',
    });
    expect(() => parseCC1DiskAck(malformed)).not.toThrow();
    expect(parseCC1DiskAck(malformed)).toBeNull();
  });

  test('returns null on malformed JSON', () => {
    expect(parseCC1DiskAck('{')).toBeNull();
  });

  test('returns null for unknown contract version', () => {
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: 2,
          ch: CC1_CHANNEL_DISK_ACK,
          seq: 1,
          docName: 'notes/intro',
          sv: validBase64,
        }),
      ),
    ).toBeNull();
  });

  test('returns null for a different channel', () => {
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: 'files',
          seq: 1,
          docName: 'notes/intro',
          sv: validBase64,
        }),
      ),
    ).toBeNull();
  });

  test('returns null when documentPath is missing or empty', () => {
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: CC1_CHANNEL_DISK_ACK,
          seq: 1,
          sv: validBase64,
        }),
      ),
    ).toBeNull();
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: CC1_CHANNEL_DISK_ACK,
          seq: 1,
          docName: '',
          sv: validBase64,
        }),
      ),
    ).toBeNull();
  });

  test('returns null when sv is missing or empty', () => {
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: CC1_CHANNEL_DISK_ACK,
          seq: 1,
          docName: 'notes/intro',
          sv: '',
        }),
      ),
    ).toBeNull();
    expect(
      parseCC1DiskAck(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: CC1_CHANNEL_DISK_ACK,
          seq: 1,
          docName: 'notes/intro',
        }),
      ),
    ).toBeNull();
  });
});

describe('dispatchCC1Stateless', () => {
  const validBase64 = Buffer.from(new Uint8Array([0xde, 0xad, 0xbe, 0xef])).toString('base64');

  test('routes server-info to onServerInfo', () => {
    let received: string | null = null;
    dispatchCC1Stateless(
      JSON.stringify({
        v: CC1_CONTRACT_VERSION,
        ch: 'server-info',
        seq: 0,
        serverInstanceId: 'abc-123',
      }),
      { onServerInfo: (p) => (received = p.serverInstanceId) },
    );
    expect(received).toBe('abc-123');
  });

  test('a branch-switched message from an older host reaches only onUnknown', () => {
    const raw = JSON.stringify({
      v: CC1_CONTRACT_VERSION,
      ch: 'branch-switched',
      seq: 1,
      branch: 'feature/auth',
    });
    const handlers = {
      onServerInfo: vi.fn(),
      onDiskAck: vi.fn(),
      onDerivedView: vi.fn(),
      onAgentReply: vi.fn(),
      onContent: vi.fn(),
      onBrainOpen: vi.fn(),
      onUnreadableBrainOpen: vi.fn(),
      onUnknown: vi.fn(),
    };
    dispatchCC1Stateless(raw, handlers);
    const { onUnknown, ...others } = handlers;
    expect(onUnknown.mock.calls).toEqual([[raw]]);
    for (const handler of Object.values(others)) expect(handler).not.toHaveBeenCalled();
  });

  test('routes disk-ack to onDiskAck with decoded sv', () => {
    let receivedDoc: string | null = null;
    let receivedSv: Uint8Array | null = null;
    dispatchCC1Stateless(
      JSON.stringify({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_DISK_ACK,
        seq: 1,
        docName: 'notes/intro',
        sv: validBase64,
      }),
      {
        onDiskAck: (p) => {
          receivedDoc = p.documentPath;
          receivedSv = p.sv;
        },
      },
    );
    expect(receivedDoc).toBe('notes/intro');
    expect(receivedSv).toBeInstanceOf(Uint8Array);
  });

  test('routes derived-view to onDerivedView', () => {
    let received: string | null = null;
    dispatchCC1Stateless(JSON.stringify({ v: CC1_CONTRACT_VERSION, ch: 'files', seq: 3 }), {
      onDerivedView: (p) => (received = p.ch),
    });
    expect(received).toBe('files');
  });

  test('routes the content signal to onContent, never to onUnknown', () => {
    const onContent = vi.fn();
    const onUnknown = vi.fn();
    dispatchCC1Stateless(JSON.stringify({ v: 1, ch: 'content', seq: 1, docs: ['notes/a'] }), {
      onContent,
      onUnknown,
    });
    dispatchCC1Stateless(JSON.stringify({ v: 1, ch: 'content', seq: 2 }), { onUnknown });
    expect(onContent).toHaveBeenCalledWith(expect.objectContaining({ docs: ['notes/a'] }));
    expect(onUnknown).not.toHaveBeenCalled();
  });

  test('routes an agent reply to onAgentReply and a malformed one to onUnknown', () => {
    const onAgentReply = vi.fn();
    const onUnknown = vi.fn();
    const reply = {
      v: 1,
      ch: 'agent-reply',
      seq: 4,
      threadId: 't-1',
      title: 'q3',
      agentName: null,
    };
    dispatchCC1Stateless(JSON.stringify(reply), { onAgentReply, onUnknown });
    dispatchCC1Stateless(JSON.stringify({ ...reply, threadId: '' }), { onAgentReply, onUnknown });
    expect(onAgentReply.mock.calls).toEqual([[reply]]);
    expect(onUnknown).toHaveBeenCalledTimes(1);
  });

  test('server-info carries the brain open phase, and a phase it cannot read is left out and reported', () => {
    const onServerInfo = vi.fn();
    const onUnreadableBrainOpen = vi.fn();
    const onUnknown = vi.fn();
    const handlers = { onServerInfo, onUnreadableBrainOpen, onUnknown };
    const info = { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'abc-123' };
    const checking = { phase: 'checking', done: 3, total: 10 };
    const unreadable = JSON.stringify({ ...info, projectOpen: { phase: 'later' } });
    dispatchCC1Stateless(JSON.stringify(info), handlers);
    dispatchCC1Stateless(JSON.stringify({ ...info, projectOpen: checking }), handlers);
    dispatchCC1Stateless(unreadable, handlers);
    expect(onServerInfo.mock.calls).toEqual([
      [info],
      [{ ...info, projectOpen: checking }],
      [{ ...info, projectOpen: undefined }],
    ]);
    expect(onUnreadableBrainOpen.mock.calls).toEqual([[unreadable]]);
    expect(onUnknown).not.toHaveBeenCalled();
  });

  test('server-info keeps a folder sync pause it does not know, and leaves out and reports one it cannot read', () => {
    const onServerInfo = vi.fn();
    const onUnreadableFolderSync = vi.fn();
    const handlers = { onServerInfo, onUnreadableFolderSync };
    const info = { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'abc-123' };
    const paused = {
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    };
    const unknownKind = { ...paused, pauses: [{ ...paused.pauses[0], kind: 'future-kind' }] };
    const unreadable = JSON.stringify({
      ...info,
      folderSync: { ...paused, pauses: [{ ...paused.pauses[0], kind: 7 }] },
    });
    dispatchCC1Stateless(JSON.stringify({ ...info, folderSync: paused }), handlers);
    dispatchCC1Stateless(JSON.stringify({ ...info, folderSync: unknownKind }), handlers);
    dispatchCC1Stateless(unreadable, handlers);
    expect(onServerInfo.mock.calls).toEqual([
      [{ ...info, folderSync: paused }],
      [{ ...info, folderSync: unknownKind }],
      [{ ...info, folderSync: undefined }],
    ]);
    expect(onUnreadableFolderSync.mock.calls).toEqual([[unreadable]]);
  });

  test('routes each brain open phase to onBrainOpen, and one it cannot read as no phase', () => {
    const onBrainOpen = vi.fn();
    const onUnreadableBrainOpen = vi.fn();
    const onUnknown = vi.fn();
    const handlers = {
      onBrainOpen,
      onUnreadableBrainOpen,
      onUnknown,
    };
    const envelope = { v: 1, ch: 'project-open', seq: 2 };
    const failure = { file: 'notes/a.md', mismatch: 'stored-copy' };
    const phases = [
      { ...envelope, phase: 'checking', done: 0, total: 10_000 },
      {
        ...envelope,
        phase: 'failed',
        reason: 'copy-mismatch',
        failures: [failure],
        failureCount: 3,
      },
      { ...envelope, phase: 'open' },
    ];
    for (const phase of phases) {
      dispatchCC1Stateless(JSON.stringify(phase), handlers);
    }
    const malformed = [
      { ...envelope, phase: 'checking', done: -1, total: 10 },
      { ...envelope, phase: 'failed', reason: 'copy-mismatch', failures: [], failureCount: 1 },
      {
        ...envelope,
        phase: 'failed',
        reason: 'copy-mismatch',
        failures: Array.from({ length: 101 }, () => failure),
        failureCount: 101,
      },
      { ...envelope, phase: 'later' },
    ].map((payload) => JSON.stringify(payload));
    for (const payload of malformed) dispatchCC1Stateless(payload, handlers);
    expect(onBrainOpen.mock.calls).toEqual([
      ...phases.map((phase) => [phase]),
      ...malformed.map(() => [undefined]),
    ]);
    expect(onUnreadableBrainOpen.mock.calls).toEqual(malformed.map((payload) => [payload]));
    expect(onUnknown).not.toHaveBeenCalled();
  });

  test('routes unparseable payload to onUnknown', () => {
    let received: string | null = null;
    dispatchCC1Stateless('{not-json', { onUnknown: (raw) => (received = raw) });
    expect(received).toBe('{not-json');
  });

  test('omitted handler is a no-op (no throw, no consumer fires)', () => {
    let diskAckFired = false;
    expect(() => {
      dispatchCC1Stateless(
        JSON.stringify({
          v: CC1_CONTRACT_VERSION,
          ch: 'server-info',
          seq: 1,
          serverInstanceId: 'abc-123',
        }),
        { onDiskAck: () => (diskAckFired = true) },
      );
    }).not.toThrow();
    expect(diskAckFired).toBe(false);
  });

  test('parsers are mutually exclusive — disk-ack payload does NOT fire onDerivedView', () => {
    let diskAckFired = false;
    let derivedFired = false;
    dispatchCC1Stateless(
      JSON.stringify({
        v: CC1_CONTRACT_VERSION,
        ch: CC1_CHANNEL_DISK_ACK,
        seq: 1,
        docName: 'd',
        sv: validBase64,
      }),
      {
        onDiskAck: () => (diskAckFired = true),
        onDerivedView: () => (derivedFired = true),
      },
    );
    expect(diskAckFired).toBe(true);
    expect(derivedFired).toBe(false);
  });
});
