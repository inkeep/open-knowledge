import {
  BrainDbBusyError,
  dbErrorCode,
  isCapacityFailure,
  isClosedHandleError,
  isDeterministicDataFailure,
} from '../db/errors.ts';
import { UnreadableLinkStateError } from './link-state.ts';

export type LinkFailure = 'page' | 'infrastructure' | 'unknown';

export function classifyLinkFailure(error: unknown): LinkFailure {
  if (error instanceof UnreadableLinkStateError || isDeterministicDataFailure(error)) return 'page';
  if (
    error instanceof BrainDbBusyError ||
    isCapacityFailure(error) ||
    isClosedHandleError(error) ||
    dbErrorCode(error) !== undefined
  )
    return 'infrastructure';
  return 'unknown';
}
