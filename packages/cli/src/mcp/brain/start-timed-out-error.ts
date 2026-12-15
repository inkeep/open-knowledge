import { LOCAL_BRAIN_START_TIMED_OUT_ERROR_NAME } from './brain-error-names.ts';

export class LocalBrainStartTimedOutError extends Error {
  constructor(alias: string, reason: string) {
    super(`\`${alias}\` could not be started: ${reason}`);
    this.name = LOCAL_BRAIN_START_TIMED_OUT_ERROR_NAME;
  }
}
