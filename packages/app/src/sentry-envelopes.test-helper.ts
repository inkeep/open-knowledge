import { expect } from 'vitest';
import { CANARY_PAGE_PATH, CANARY_TOKEN } from './sentry-page-load.test-helper';

export {
  sentErrors,
  sentTransactions,
  withStubTransport,
} from './sentry-page-load.test-helper';

export function expectNoCanaryPageName(envelopes: unknown[]): void {
  const wire = JSON.stringify(envelopes).toLowerCase();
  for (const form of [
    CANARY_PAGE_PATH,
    encodeURIComponent(CANARY_PAGE_PATH),
    encodeURI(CANARY_PAGE_PATH),
    CANARY_TOKEN,
  ]) {
    expect(wire).not.toContain(form.toLowerCase());
  }
}
