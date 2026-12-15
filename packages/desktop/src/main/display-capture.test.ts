import { describe, expect, it, vi } from 'vitest';
import {
  type DisplayCaptureRequest,
  decideDisplayCapture,
  installOwnWindowDisplayCapture,
} from './display-capture.ts';

interface FakeFrame {
  readonly parent: FakeFrame | null;
  readonly id: string;
}

const top: FakeFrame = { parent: null, id: 'top' };
const child: FakeFrame = { parent: top, id: 'child' };
const strangerTop: FakeFrame = { parent: null, id: 'stranger' };
const owns = (frame: FakeFrame) => frame.id !== 'stranger';

function request(overrides: Partial<DisplayCaptureRequest<FakeFrame>> = {}) {
  return {
    frame: top,
    videoRequested: true,
    audioRequested: false,
    userGesture: true,
    ...overrides,
  };
}

describe('decideDisplayCapture', () => {
  it('grants the requesting top frame of an own window, video only', () => {
    expect(decideDisplayCapture(request(), owns)).toEqual({
      grant: true,
      streams: { video: top },
    });
  });

  it('never grants audio, even when audio was requested', () => {
    const decision = decideDisplayCapture(request({ audioRequested: true }), owns);
    expect(decision).toEqual({ grant: true, streams: { video: top } });
  });

  it.each([
    ['no frame', { frame: null }, 'no-frame'],
    ['no video requested', { videoRequested: false }, 'no-video'],
    ['no user gesture', { userGesture: false }, 'no-user-gesture'],
    ['a subframe', { frame: child }, 'subframe'],
    ['a frame of a window we do not own', { frame: strangerTop }, 'foreign-frame'],
  ] as const)('refuses %s', (_label, overrides, reason) => {
    expect(decideDisplayCapture(request(overrides), owns)).toEqual({ grant: false, reason });
  });
});

describe('installOwnWindowDisplayCapture', () => {
  function install(ownsFrame: (frame: FakeFrame) => boolean) {
    let handler:
      | ((
          request: DisplayCaptureRequest<FakeFrame>,
          callback: (streams: { video?: FakeFrame }) => void,
        ) => void)
      | undefined;
    const logger = { info: vi.fn(), warn: vi.fn() };
    installOwnWindowDisplayCapture(
      {
        setDisplayMediaRequestHandler(next) {
          handler = next;
        },
      },
      { ownsFrame, logger },
    );
    if (handler === undefined) throw new Error('no handler was installed');
    const installed = handler;
    return {
      logger,
      respond(input: DisplayCaptureRequest<FakeFrame>) {
        const callback = vi.fn();
        installed(input, callback);
        return callback;
      },
    };
  }

  it('answers a granted request with the requesting frame and nothing else', () => {
    const { respond } = install(owns);
    const callback = respond(request({ audioRequested: true }));
    expect(callback).toHaveBeenCalledExactlyOnceWith({ video: top });
  });

  it('answers a refused request with no streams and logs the reason', () => {
    const { respond, logger } = install(owns);
    const callback = respond(request({ userGesture: false }));
    expect(callback).toHaveBeenCalledExactlyOnceWith({});
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'display-capture.refused', reason: 'no-user-gesture' },
      'display capture refused',
    );
  });

  it('refuses when the ownership check throws', () => {
    const { respond } = install(() => {
      throw new Error('frame destroyed');
    });
    expect(respond(request())).toHaveBeenCalledExactlyOnceWith({});
  });
});
