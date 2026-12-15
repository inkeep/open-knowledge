import { describe, expect, test, vi } from 'vitest';
import { presentationCopy } from '../main/cloud/presentation-window.test-helper.ts';
import type { IpcInvoker } from '../shared/ipc-invoke.ts';
import { createSlidesBridge } from './slides-bridge.ts';

function fakeInvoker(reply: (req: { kind: string }) => unknown): IpcInvoker {
  return vi.fn((_channel: string, req: unknown) =>
    Promise.resolve(reply(req as { kind: string })),
  ) as unknown as IpcInvoker;
}

describe('createSlidesBridge — happy path', () => {
  test('preview uses the existing typed dispatch channel and unwraps only its preview result', async () => {
    const reply = { ok: true, kind: 'released' };
    const invoke = fakeInvoker(() => ({ kind: 'preview', result: reply }));
    const bridge = createSlidesBridge(invoke);
    const command = { operation: 'release' as const, leaseId: 'a'.repeat(48) };
    await expect(bridge.preview(command)).resolves.toEqual(reply);
    expect(invoke).toHaveBeenCalledWith('ok:slides:dispatch', { kind: 'preview', command });
    const mismatched = createSlidesBridge(fakeInvoker(() => ({ kind: 'open', ok: true })));
    await expect(mismatched.preview(command)).rejects.toThrow('expected preview result');
  });

  test('openCloud sends the document ID with its copy and passes the open arm through', async () => {
    const invoke = fakeInvoker(() => ({ kind: 'open', ok: true }));
    const bridge = createSlidesBridge(invoke);

    await expect(bridge.openCloud('doc_talk', presentationCopy)).resolves.toEqual({
      kind: 'open',
      ok: true,
    });
    expect(invoke).toHaveBeenCalledWith('ok:slides:dispatch', {
      kind: 'cloud-open',
      documentId: 'doc_talk',
      copy: presentationCopy,
    });
  });

  test('plugin status and install send their kinds and unwrap the status with its size', async () => {
    const size = { downloadMB: 164, installedMB: 531 };
    const invoke = fakeInvoker((req) => ({
      kind: 'plugin-status',
      status: req.kind === 'plugin-install' ? { state: 'installing' } : { state: 'absent' },
      size,
    }));
    const bridge = createSlidesBridge(invoke);
    await expect(bridge.pluginStatus()).resolves.toEqual({ status: { state: 'absent' }, size });
    await expect(bridge.installPlugin()).resolves.toEqual({
      status: { state: 'installing' },
      size,
    });
    expect(invoke).toHaveBeenCalledWith('ok:slides:dispatch', { kind: 'plugin-install' });
    const mismatched = createSlidesBridge(fakeInvoker(() => ({ kind: 'open', ok: true })));
    await expect(mismatched.pluginStatus()).rejects.toThrow('expected plugin-status result');
  });

  test('a failure arm is a value, not a throw — the renderer renders the reason', async () => {
    const bridge = createSlidesBridge(
      fakeInvoker(() => ({ kind: 'open', ok: false, reason: 'load-failed' })),
    );
    await expect(bridge.openCloud('deck', presentationCopy)).resolves.toEqual({
      kind: 'open',
      ok: false,
      reason: 'load-failed',
    });
  });
});

describe('createSlidesBridge — wrong-arm guards', () => {
  test('openCloud throws when main answers with the plugin-status arm', async () => {
    const bridge = createSlidesBridge(
      fakeInvoker(() => ({
        kind: 'plugin-status',
        status: { state: 'ready' },
        size: { downloadMB: 0, installedMB: 0 },
      })),
    );
    await expect(bridge.openCloud('deck', presentationCopy)).rejects.toThrow(
      'expected open result',
    );
  });

  test('a malformed reply with no arm at all is refused, not passed through', async () => {
    const bridge = createSlidesBridge(fakeInvoker(() => ({})));
    await expect(bridge.openCloud('deck', presentationCopy)).rejects.toThrow(
      'expected open result',
    );
    await expect(bridge.pluginStatus()).rejects.toThrow('expected plugin-status result');
  });
});
