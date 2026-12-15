export interface DisplayCaptureFrame {
  readonly parent: unknown;
}

export interface DisplayCaptureRequest<Frame extends DisplayCaptureFrame> {
  readonly frame: Frame | null;
  readonly videoRequested: boolean;
  readonly audioRequested: boolean;
  readonly userGesture: boolean;
}

type DisplayCaptureRefusal =
  | 'no-frame'
  | 'subframe'
  | 'foreign-frame'
  | 'no-video'
  | 'no-user-gesture';

export type DisplayCaptureDecision<Frame> =
  | { readonly grant: true; readonly streams: { readonly video: Frame } }
  | { readonly grant: false; readonly reason: DisplayCaptureRefusal };

export function decideDisplayCapture<Frame extends DisplayCaptureFrame>(
  request: DisplayCaptureRequest<Frame>,
  ownsFrame: (frame: Frame) => boolean,
): DisplayCaptureDecision<Frame> {
  const frame = request.frame;
  if (frame === null) return { grant: false, reason: 'no-frame' };
  if (!request.videoRequested) return { grant: false, reason: 'no-video' };
  if (!request.userGesture) return { grant: false, reason: 'no-user-gesture' };
  if (frame.parent !== null) return { grant: false, reason: 'subframe' };
  if (!ownsFrame(frame)) return { grant: false, reason: 'foreign-frame' };
  return { grant: true, streams: { video: frame } };
}

export interface DisplayCaptureSession<Frame extends DisplayCaptureFrame> {
  setDisplayMediaRequestHandler(
    handler: (
      request: DisplayCaptureRequest<Frame>,
      callback: (streams: { video?: Frame }) => void,
    ) => void,
  ): void;
}

export interface DisplayCaptureLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export function installOwnWindowDisplayCapture<Frame extends DisplayCaptureFrame>(
  session: DisplayCaptureSession<Frame>,
  deps: { ownsFrame: (frame: Frame) => boolean; logger: DisplayCaptureLogger },
): void {
  session.setDisplayMediaRequestHandler((request, callback) => {
    let decision: DisplayCaptureDecision<Frame>;
    try {
      decision = decideDisplayCapture(request, deps.ownsFrame);
    } catch (err) {
      deps.logger.warn(
        { event: 'display-capture.refused', reason: 'ownership-check-failed', err },
        'display capture refused: the requesting frame could not be checked',
      );
      callback({});
      return;
    }
    if (decision.grant) {
      deps.logger.info(
        { event: 'display-capture.granted', audioRequested: request.audioRequested },
        'display capture granted for the requesting window, video only',
      );
      callback(decision.streams);
      return;
    }
    deps.logger.warn(
      { event: 'display-capture.refused', reason: decision.reason },
      'display capture refused',
    );
    callback({});
  });
}
