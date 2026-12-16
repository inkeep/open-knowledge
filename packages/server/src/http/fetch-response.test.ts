import { ProblemDetailsSchema } from '@inkeep/openknowledge-core/config-api';
import { responseEnum } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { jsonResponseHeaders, problemResponse, validatedJsonResponse } from './fetch-response.ts';

describe('fetch-native API responses', () => {
  test('validates and serializes JSON with invariant wire headers', async () => {
    const result = await validatedJsonResponse(
      z.object({ value: z.number() }),
      { value: 3 },
      {
        headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' },
      },
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.response.headers.get('content-type')).toBe('application/json');
    expect(result.response.headers.get('cache-control')).toBe('no-store');
    expect(result.response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await result.response.json()).toEqual({ value: 3 });
  });

  test.each([
    ['schema validation', z.object({ value: z.number() }), { value: '3' }],
    [
      'JSON serialization',
      z.unknown(),
      (() => {
        const value: { self?: unknown } = {};
        value.self = value;
        return value;
      })(),
    ],
  ])('reports %s failures without emitting a response', async (_name, schema, value) => {
    const result = await validatedJsonResponse(schema, value);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeDefined();
  });

  test('refuses a value an open response enum does not list, as the /v1 routes do, and sends a listed one', async () => {
    const schema = z.object({ kind: responseEnum(['reference', 'script', 'file']) });

    const listed = await validatedJsonResponse(schema, { kind: 'script' });
    const unlisted = await validatedJsonResponse(schema, { kind: 'asset' });

    expect(listed.success).toBe(true);
    if (listed.success) expect(await listed.response.json()).toEqual({ kind: 'script' });
    expect(unlisted.success).toBe(false);
  });

  test('constructs schema-valid RFC Problem Details with invariant wire headers', async () => {
    const response = problemResponse(
      405,
      'urn:openknowledge:error:method-not-allowed',
      'Method not allowed.',
      {
        detail: 'Only reads are supported.',
        headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' },
      },
    );
    const body = await response.json();

    expect(response.status).toBe(405);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(ProblemDetailsSchema.parse(body)).toMatchObject({
      type: 'urn:openknowledge:error:method-not-allowed',
      title: 'Method not allowed.',
      status: 405,
      detail: 'Only reads are supported.',
    });
  });

  test('answers a problem with the request ID it hands to its observer, minting one when none is given', () => {
    const seen: string[] = [];
    const minted = problemResponse(500, 'urn:openknowledge:error:internal', 'Failed.', {
      onProblem: (_problem, requestId) => seen.push(requestId),
    });
    const given = problemResponse(500, 'urn:openknowledge:error:internal', 'Failed.', {
      requestId: 'caller-id',
      onProblem: (_problem, requestId) => seen.push(requestId),
    });

    expect(minted.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(given.headers.get('x-request-id')).toBe('caller-id');
    expect(seen).toEqual([minted.headers.get('x-request-id'), 'caller-id']);
  });

  test('builds JSON headers for bodyless HEAD responses', () => {
    const headers = jsonResponseHeaders({ 'Cache-Control': 'no-store' });

    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
  });
});
