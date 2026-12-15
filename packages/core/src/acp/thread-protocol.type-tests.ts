import {
  isChatAttachmentDraftId,
  type ThreadFailureDetail,
  type ThreadServerFrame,
} from './thread-protocol.ts';

function rejectedDraftId(value: string | undefined) {
  if (!isChatAttachmentDraftId(value)) return value;
  return undefined;
}

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
export type InvalidDraftIdKeepsString = Assert<
  Equal<ReturnType<typeof rejectedDraftId>, string | undefined>
>;

export const refusalCarriesItsReason: ThreadServerFrame = {
  op: 'error',
  code: 'not-ready',
  reason: 'retrying',
  message: 'the thread is starting over',
};

export const otherErrorsCarryNoReason: ThreadServerFrame = {
  op: 'error',
  code: 'capacity',
  // @ts-expect-error a refusal reason only travels with a not-ready error
  reason: 'closing',
  message: 'full',
};

export const installFailureCarriesItsReason: ThreadServerFrame = {
  op: 'error',
  code: 'install-failed',
  installReason: 'checksum-mismatch',
  message: 'the archive did not match',
};

export const otherErrorsCarryNoInstallReason: ThreadServerFrame = {
  op: 'error',
  code: 'spawn-failed',
  // @ts-expect-error an install reason only travels with an install-failed error
  installReason: 'download-failed',
  message: 'the agent failed to start',
};

export const refusalsCarryNoInstallReason: ThreadServerFrame = {
  op: 'error',
  code: 'not-ready',
  // @ts-expect-error an install reason only travels with an install-failed error
  installReason: 'timed-out',
  message: 'the thread is starting over',
};

export const connectFailureCarriesInstallReason: ThreadFailureDetail = {
  reason: 'connect',
  installReason: 'timed-out',
};

export const otherFailuresCarryNoInstallReason: ThreadFailureDetail = {
  reason: 'session-setup',
  // @ts-expect-error an install reason only describes a failure to connect
  installReason: 'timed-out',
};
