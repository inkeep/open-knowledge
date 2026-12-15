import { describe, expect, it } from 'vitest';
import { canonicalJson, inlineSharedComponents, isWorthSharing } from './openapi-components.ts';

const retryAfter = { description: 'Seconds to wait.', schema: { type: 'string' } };
const thingId = { in: 'path', name: 'thingId', required: true, schema: { type: 'string' } };
const notFound = {
  description: '404',
  headers: { 'Retry-After': { $ref: '#/components/headers/RetryAfter' } },
  content: { 'application/json': { schema: { $ref: '#/components/schemas/NotFound' } } },
};

describe('inlineSharedComponents', () => {
  it('puts each shared parameter, header and response back in place, through nested references, and keeps schema references', () => {
    const inlined = inlineSharedComponents({
      openapi: '3.1.1',
      paths: {
        '/v1/things/{thingId}': {
          parameters: [{ $ref: '#/components/parameters/ThingId' }],
          get: {
            operationId: 'things_get',
            parameters: [{ $ref: '#/components/parameters/ThingId' }],
            responses: { '404': { $ref: '#/components/responses/NotFound' } },
          },
        },
      },
      components: {
        schemas: { NotFound: { type: 'object' } },
        parameters: { ThingId: thingId },
        headers: { RetryAfter: retryAfter },
        responses: { NotFound: notFound },
      },
    });
    expect(inlined).toEqual({
      openapi: '3.1.1',
      paths: {
        '/v1/things/{thingId}': {
          parameters: [thingId],
          get: {
            operationId: 'things_get',
            parameters: [thingId],
            responses: {
              '404': {
                description: '404',
                headers: { 'Retry-After': retryAfter },
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/NotFound' } },
                },
              },
            },
          },
        },
      },
      components: { schemas: { NotFound: { type: 'object' } } },
    });
  });

  it('refuse a reference to a component the document does not have', () => {
    expect(() =>
      inlineSharedComponents({
        paths: {
          '/v1/things': { get: { parameters: [{ $ref: '#/components/parameters/Gone' }] } },
        },
        components: {},
      }),
    ).toThrow('#/components/parameters/Gone names no component');
  });

  it('refuse a reference that leads back to itself', () => {
    expect(() =>
      inlineSharedComponents({
        paths: {
          '/v1/things': { get: { responses: { '200': { $ref: '#/components/responses/A' } } } },
        },
        components: { responses: { A: { $ref: '#/components/responses/A' } } },
      }),
    ).toThrow('#/components/responses/A refers to itself');
  });
});

describe('canonicalJson and isWorthSharing', () => {
  it('give equal objects in any key order one spelling', () => {
    expect(canonicalJson({ b: [1, { d: 2, c: 3 }], a: 'x' })).toBe(
      canonicalJson({ a: 'x', b: [1, { c: 3, d: 2 }] }),
    );
  });

  it('share an object from 128 bytes of JSON, counting multibyte characters by their bytes', () => {
    expect(isWorthSharing('x'.repeat(127))).toBe(false);
    expect(isWorthSharing('x'.repeat(128))).toBe(true);
    expect(isWorthSharing('’'.repeat(43))).toBe(true);
  });
});
