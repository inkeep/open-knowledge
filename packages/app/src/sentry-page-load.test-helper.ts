import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { hashFromDocPath } from '@/lib/doc-hash';

type SentryModule = typeof import('@sentry/react');

export const sentryPageLoadEnvelopes: unknown[] = [];

interface SentTransaction {
  type: 'transaction';
  transaction?: string;
  timestamp: number;
  contexts: { trace: { op: string; status?: string; data: Record<string, unknown> } };
  measurements?: Record<string, { value: number; unit: string }>;
  spans: { op?: string; data: Record<string, unknown> }[];
}

export const CANARY_TOKEN = 'okcanary7q';
export const CANARY_PAGE_PATH = `Secret ${CANARY_TOKEN} plans/Launch ${CANARY_TOKEN} day`;
const CANARY_WORKSPACE = `team-${CANARY_TOKEN}`;
const CANARY_BRAIN = `notes-${CANARY_TOKEN}`;
const CANARY_INVITATION = `inv-${CANARY_TOKEN}-4821`;
export const UNADDRESSED_CANARY_PAGE_PATH = `Hidden ${CANARY_TOKEN} folder/Restored ${CANARY_TOKEN} tab`;
export const SECOND_CANARY_PAGE_PATH = `Secret ${CANARY_TOKEN} plans/Second ${CANARY_TOKEN} page`;

export function withStubTransport(actual: SentryModule, envelopes: unknown[]): SentryModule {
  return {
    ...actual,
    init: (options: Parameters<SentryModule['init']>[0]) =>
      actual.init({
        ...options,
        transport: () => ({
          send: async (envelope) => {
            envelopes.push(envelope);
            return { statusCode: 200 };
          },
          flush: async () => true,
        }),
      }),
  };
}

function isTransaction(payload: unknown): payload is SentTransaction {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'type' in payload &&
    payload.type === 'transaction'
  );
}

interface SentError {
  request?: { url?: string };
  environment?: string;
  tags?: Record<string, string>;
  exception: { values: { value?: string }[] };
  breadcrumbs: { category?: string; message?: string; data?: Record<string, unknown> }[];
}

function sentPayloads(envelopes: unknown[], itemType: string): unknown[] {
  return envelopes.flatMap((envelope) => {
    const [, items] = envelope as [unknown, [{ type: string }, unknown][]];
    return items.filter(([header]) => header.type === itemType).map(([, payload]) => payload);
  });
}

export function sentTransactions(envelopes: unknown[]): SentTransaction[] {
  return sentPayloads(envelopes, 'transaction').filter(isTransaction);
}

export function sentErrors(envelopes: unknown[]): SentError[] {
  return sentPayloads(envelopes, 'event') as SentError[];
}

export function addressCanaryPage(): void {
  history.replaceState(
    null,
    '',
    `/${CANARY_WORKSPACE}/${CANARY_BRAIN}/${hashFromDocPath(storedDocumentPath(`${CANARY_PAGE_PATH}.md`))}`,
  );
}

export function navigateToCanaryInvitation(): void {
  history.pushState(null, '', `/invitations/${CANARY_INVITATION}`);
}

export function navigateToSecondCanaryPage(): void {
  history.pushState(
    null,
    '',
    `${location.pathname}${hashFromDocPath(storedDocumentPath(`${SECOND_CANARY_PAGE_PATH}.md`))}`,
  );
}

export function blockMainThread(ms: number): void {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}

export function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}
