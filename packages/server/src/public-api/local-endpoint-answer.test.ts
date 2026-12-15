import {
  LOCAL_ENDPOINT_STATE_HEADER,
  type LocalEndpointState,
} from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  createPublicApiClient,
  publicApiAnswerEndsSession,
  publicApiCallMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { localEndpointStateAnswer } from './local-endpoint-answer.ts';

function answer(state: LocalEndpointState): Response {
  const { status, headers, body } = localEndpointStateAnswer(state);
  return new Response(body, { status, headers });
}

async function failureThroughPublicApiClient(response: Response) {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://127.0.0.1:43123',
    validation: 'except-outputs',
    fetch: async () => response.clone(),
  });
  const failure = await client.me.get().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeDefined();
  return classifyPublicApiError(failure);
}

describe("the endpoint's own answers", () => {
  test.each([
    {
      state: 'signed_out',
      status: 401,
      code: 'UNAUTHORIZED',
      kind: 'unauthorized',
      endsSession: true,
      mayHaveApplied: false,
    },
    {
      state: 'cloud_unreachable',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      kind: 'unavailable',
      endsSession: false,
      mayHaveApplied: false,
    },
    {
      state: 'outcome_unknown',
      status: 504,
      code: 'GATEWAY_TIMEOUT',
      kind: 'timeout',
      endsSession: false,
      mayHaveApplied: true,
    },
  ] as const)('$state is marked and reads as the public API $code answer', async (expected) => {
    const response = answer(expected.state);

    expect(response.status).toBe(expected.status);
    expect(response.headers.get(LOCAL_ENDPOINT_STATE_HEADER)).toBe(expected.state);
    expect(await publicApiAnswerEndsSession(response)).toBe(expected.endsSession);
    const failure = await failureThroughPublicApiClient(response);
    expect(failure).toMatchObject({
      source: 'api',
      code: expected.code,
      kind: expected.kind,
      status: expected.status,
    });
    expect(publicApiCallMayHaveApplied(failure)).toBe(expected.mayHaveApplied);
  });
});
