import {
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { federatedFailure } from './failure.ts';
import { apiCallFailed, keyedRetryAdvised } from './relay.ts';

type PublicApi = ReturnType<typeof createPublicApiClient<'except-outputs'>>;

async function refused(
  data: unknown,
  call: (api: PublicApi) => Promise<unknown>,
  code = 'CONFLICT',
  headers: Record<string, string> = {},
) {
  const api = createPublicApiClient({
    connection: { connectionType: 'local_mcp' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      Response.json(
        { code, message: 'Refused.', ...(data === undefined ? {} : { data }) },
        { status: 409, headers },
      ),
  });
  return call(api).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
}

const removeDomain = (api: PublicApi) =>
  api.workspaces.companyDomains.remove({ workspaceId: 'w-1', domain: 'acme.test' });

const publishPage = (api: PublicApi) =>
  api.brains.site.pages.publish({
    brainId: 'b-1',
    documentId: '0b8f6f0e-6a1e-4f4e-9a59-2f1f0d3c1a77',
    idempotencyKey: '4ce02547-1d9b-4f47-8e8c-002c3b2e31fd',
  });

test.each([true, false])(
  'relays a cause a later release adds as retryable %s exactly when it carries Retry-After',
  async (retryable) => {
    const relayed = apiCallFailed(
      await refused(
        undefined,
        removeDomain,
        'DOMAINS_PAUSED',
        retryable ? { 'retry-after': '2' } : {},
      ),
      false,
    ).structuredContent;

    expect(relayed).toMatchObject({ error: { status: 409, retryable } });
  },
);

test.each([
  { cause: 'CONCURRENT_OPERATION', code: 'concurrent-operation', retryable: true },
  { cause: 'IDEMPOTENCY_KEY_REUSED', code: 'idempotency-key-reused', retryable: false },
])('relays the publish retry decision for $cause', async ({ cause, code, retryable }) => {
  const relayed = apiCallFailed(
    await refused(undefined, publishPage, cause, retryable ? { 'retry-after': '2' } : {}),
    false,
  ).structuredContent;

  expect(relayed.error).toMatchObject({ code, status: 409, retryable });
});

test.each([
  { code: 'CONCURRENT_OVERWRITE_REFUSED', data: { file: 'alpha.md' }, retryable: true },
  { code: 'CONCURRENT_OVERWRITE_REFUSED', data: { file: 'alpha.md' }, retryable: false },
  { code: 'BRAIN_BUSY', data: undefined, retryable: true },
  { code: 'BRAIN_BUSY', data: { strandedDocs: ['notes/a'] }, retryable: false },
])(
  'relays $code, whose retry varies, as retryable $retryable exactly when it carries Retry-After',
  async ({ code, data, retryable }) => {
    const relayed = apiCallFailed(
      await refused(
        data,
        (api) =>
          api.brains.documents.content.write({
            brainId: 'b-1',
            documentId: '0b8f6f0e-6a1e-4f4e-9a59-2f1f0d3c1a77',
            content: 'Replaced.\n',
            mode: 'replace',
          }),
        code,
        retryable ? { 'retry-after': '3' } : {},
      ),
      false,
    ).structuredContent;

    expect(relayed.error).toMatchObject({ retryable });
  },
);

test('keeps its own retryable for a later reason on an operation that answers no shared refusal cause', async () => {
  const data = { reason: 'transfer_paused', retryable: true };
  const error = await refused(data, (api) =>
    api.brains.transfers.preview({
      brainId: 'b-1',
      targetWorkspaceId: '0b8f6f0e-6a1e-4f4e-9a59-2f1f0d3c1a77',
      audience: 'restricted',
    }),
  );

  const relayed = apiCallFailed(error, true).structuredContent;

  expect(relayed.error).toMatchObject({ retryable: false, status: 409 });
  expect(relayed.error).not.toHaveProperty('data');
});

test('a change the Worker paced after a 503 under a code this build does not know keeps its same-key retry advice', async () => {
  const api = createPublicApiClient({
    connection: { connectionType: 'local_mcp' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      Response.json(
        { code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', message: 'Try again later.' },
        { status: 503, headers: { 'retry-after': '2' } },
      ),
  });
  const answered = await publishPage(api).then(
    () => expect.unreachable('the refused call resolved'),
    (error: unknown) => error,
  );
  const paced = federatedFailure(
    { api: classifyPublicApiError(answered), retryAfterSeconds: 2 },
    answered,
  );
  const relayed = apiCallFailed(paced, false).structuredContent;
  expect(relayed.error).toMatchObject({ retryable: false });
  expect(relayed.error === undefined ? false : keyedRetryAdvised(relayed.error)).toBe(true);
});
