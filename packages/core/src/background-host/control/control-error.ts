import type { CloudAuthErrorCode } from '../../cloud-auth/errors.ts';

export const CONTROL_ERROR_CODES = [
  'unsupported',
  'busy',
  'not-found',
  'bad-request',
  'unreachable',
  'failed',
  'ending',
] as const;
export type ControlErrorCode = (typeof CONTROL_ERROR_CODES)[number];

export interface ControlProtocolRange {
  readonly min: number;
  readonly max: number;
}

export class ControlError extends Error {
  readonly code: ControlErrorCode;
  readonly accepts: ControlProtocolRange | 'unreadable' | undefined;
  readonly reason: CloudAuthErrorCode | undefined;

  constructor(
    code: ControlErrorCode,
    message: string,
    accepts?: ControlProtocolRange | 'unreadable',
    reason?: CloudAuthErrorCode,
  ) {
    super(message);
    this.name = 'ControlError';
    this.code = code;
    this.accepts = accepts;
    this.reason = reason;
  }
}
