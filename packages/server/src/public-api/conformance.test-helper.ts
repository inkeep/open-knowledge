import {
  listPublicApiProcedures,
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';

export const PUBLIC_API_CONFORMANCE_VECTORS = [
  'json-proto-key',
  'json-constructor-prototype',
  'query-proto-bracket',
  'urlencoded-body',
  'multipart-body',
  'text-plain-body',
  'oversize-declared-length',
  'oversize-streamed',
  'malformed-json',
  'unknown-path',
  'request-id',
  'unauthenticated',
  'fault-masking',
  'opaque-origin-bodyless-post',
  'foreign-project',
] as const;

export type PublicApiConformanceVector = (typeof PUBLIC_API_CONFORMANCE_VECTORS)[number];

type HeaderMap = Readonly<Record<string, string>>;

export interface PublicApiConformanceTarget {
  readonly label: string;
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>;
  readonly jsonRoute: {
    readonly method: string;
    readonly path: string;
    readonly validBody?: Readonly<Record<string, unknown>>;
    readonly headers?: HeaderMap;
  };
  readonly getRoute: { readonly path: string; readonly headers?: HeaderMap };
  readonly unknownPath: string;
  readonly maxBodyBytes: number;
  readonly requestIdHeader?: { readonly echoesValidInbound: boolean };
  readonly unauthenticated?: {
    readonly path: string;
    readonly method: string;
    readonly expectChallenge: boolean;
  };
  readonly fault?: {
    readonly trigger: (headers: HeaderMap) => Promise<Response>;
    readonly secrets: readonly string[];
  };
  readonly opaqueOriginPost?: {
    readonly path: string;
    readonly headers?: HeaderMap;
    readonly listed: boolean;
    readonly code?: 'INVALID_ORIGIN';
  };
  readonly foreignProject?: {
    readonly served: Parameters<typeof listPublicApiProcedures>[0];
    readonly projectId: string;
    readonly headers?: HeaderMap;
  };
  readonly skip?: Readonly<Partial<Record<PublicApiConformanceVector, string>>>;
}

type StreamingInit = RequestInit & { readonly duplex: 'half' };

const NO_STORE = /(?:^|,)\s*no-store\s*(?:,|$)/i;
const JSON_CONTENT_TYPE = /^application\/(?:[\w.!#$&^-]+\+)?json\s*(?:;|$)/i;
const PROTOTYPE_POLLUTION = /prototype pollution/i;
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const INVALID_REQUEST_ID = 'conformance request id <invalid>';
const PAD_CHUNK_BYTES = 16 * 1024;
const OPAQUE_ORIGINS = ['null', 'file://'] as const;
const REGISTERED_ERROR_CODES: ReadonlySet<string> = new Set([
  ...PUBLIC_API_ERROR_CODES,
  ...PUBLIC_API_TRANSPORT_ERROR_CODES,
]);

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function expectEnvelope(
  response: Response,
  status: number,
  code: string,
): Promise<Record<string, unknown>> {
  const body = parseBody(await response.text());
  expect({ status: response.status, body }).toMatchObject({
    status,
    body: { defined: expect.any(Boolean), code, message: expect.any(String) },
  });
  expect({
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
  }).toEqual({
    cacheControl: expect.stringMatching(NO_STORE),
    contentType: expect.stringMatching(JSON_CONTENT_TYPE),
  });
  return body as Record<string, unknown>;
}

function jsonWithRawEntry(entry: string, body: Readonly<Record<string, unknown>> = {}): string {
  const entries = Object.entries(body).map(
    ([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`,
  );
  return `{${[entry, ...entries].join(',')}}`;
}

function oversizeJson(maxBodyBytes: number): string {
  return `{"pad":"${'x'.repeat(maxBodyBytes + PAD_CHUNK_BYTES)}"}`;
}

function oversizeStream(maxBodyBytes: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chunk = encoder.encode('x'.repeat(PAD_CHUNK_BYTES));
  let remaining = maxBodyBytes + PAD_CHUNK_BYTES * 2;
  let opened = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!opened) {
        opened = true;
        controller.enqueue(encoder.encode('{"pad":"'));
      } else if (remaining > 0) {
        remaining -= chunk.byteLength;
        controller.enqueue(chunk);
      } else {
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      }
    },
  });
}

function sendToJsonRoute(
  target: PublicApiConformanceTarget,
  body: BodyInit,
  contentType: string | undefined,
  extraHeaders: HeaderMap = {},
): Promise<Response> {
  const headers = new Headers({ ...target.jsonRoute.headers, ...extraHeaders });
  if (contentType !== undefined) headers.set('content-type', contentType);
  return target.fetch(target.jsonRoute.path, { method: target.jsonRoute.method, headers, body });
}

function withQuery(path: string, query: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${query}`;
}

function declared<V>(value: V | undefined, field: string): V {
  if (value === undefined) throw new Error(`The conformance target declares no ${field}`);
  return value;
}

interface RequestIdProbe {
  readonly label: string;
  readonly status: (status: number) => boolean;
  readonly send: (headers: HeaderMap) => Promise<Response>;
}

function requestIdProbes(target: PublicApiConformanceTarget): RequestIdProbe[] {
  const probes: RequestIdProbe[] = [
    {
      label: 'success',
      status: (status) => status >= 200 && status < 300,
      send: (headers) =>
        target.fetch(target.getRoute.path, { headers: { ...target.getRoute.headers, ...headers } }),
    },
    {
      label: 'unknown path',
      status: (status) => status === 404,
      send: (headers) =>
        target.fetch(target.unknownPath, { headers: { ...target.getRoute.headers, ...headers } }),
    },
    {
      label: 'unsupported media type',
      status: (status) => status === 415,
      send: (headers) =>
        sendToJsonRoute(target, 'conformance', 'text/plain;charset=UTF-8', headers),
    },
  ];
  const route = target.unauthenticated;
  if (route !== undefined) {
    probes.push({
      label: 'unauthenticated',
      status: (status) => status === 401,
      send: (headers) => target.fetch(route.path, { method: route.method, headers }),
    });
  }
  const fault = target.fault;
  if (fault !== undefined) {
    probes.push({
      label: 'masked fault',
      status: (status) => status >= 500 && status < 600,
      send: (headers) => fault.trigger(headers),
    });
  }
  return probes;
}

interface RequestIdObservation {
  readonly probe: string;
  readonly status: number;
  readonly requestId: string | null;
}

async function observeRequestId(
  probe: RequestIdProbe,
  inbound: string,
): Promise<RequestIdObservation> {
  const response = await probe.send({ 'x-request-id': inbound });
  await response.body?.cancel();
  return {
    probe: probe.label,
    status: response.status,
    requestId: response.headers.get('x-request-id'),
  };
}

async function expectPrototypePollutionRefused(response: Response): Promise<void> {
  const body = await expectEnvelope(response, 400, 'BAD_REQUEST');
  expect(body.message).toMatch(PROTOTYPE_POLLUTION);
}

const VECTORS: Readonly<
  Record<PublicApiConformanceVector, (target: PublicApiConformanceTarget) => Promise<void>>
> = {
  'json-proto-key': async (target) => {
    const body = jsonWithRawEntry('"__proto__":{"polluted":"yes"}', target.jsonRoute.validBody);
    await expectPrototypePollutionRefused(await sendToJsonRoute(target, body, 'application/json'));
  },
  'json-constructor-prototype': async (target) => {
    const body = jsonWithRawEntry(
      '"conformanceProbe":{"constructor":{"prototype":{"polluted":"yes"}}}',
      target.jsonRoute.validBody,
    );
    await expectPrototypePollutionRefused(await sendToJsonRoute(target, body, 'application/json'));
  },
  'query-proto-bracket': async (target) => {
    const response = await target.fetch(withQuery(target.getRoute.path, '__proto__[x]=1'), {
      headers: target.getRoute.headers,
    });
    await expectPrototypePollutionRefused(response);
  },
  'urlencoded-body': async (target) => {
    const form = new URLSearchParams(
      Object.entries(target.jsonRoute.validBody ?? { query: 'conformance' }).map(([key, value]) => [
        key,
        String(value),
      ]),
    );
    await expectEnvelope(
      await sendToJsonRoute(target, form, 'application/x-www-form-urlencoded'),
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    );
  },
  'multipart-body': async (target) => {
    const form = new FormData();
    form.set('payload', JSON.stringify(target.jsonRoute.validBody ?? {}));
    await expectEnvelope(
      await sendToJsonRoute(target, form, undefined),
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    );
  },
  'text-plain-body': async (target) => {
    await expectEnvelope(
      await sendToJsonRoute(
        target,
        JSON.stringify(target.jsonRoute.validBody ?? {}),
        'text/plain;charset=UTF-8',
      ),
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    );
  },
  'oversize-declared-length': async (target) => {
    await expectEnvelope(
      await sendToJsonRoute(target, oversizeJson(target.maxBodyBytes), 'application/json'),
      413,
      'PAYLOAD_TOO_LARGE',
    );
  },
  'oversize-streamed': async (target) => {
    const headers = new Headers(target.jsonRoute.headers);
    headers.set('content-type', 'application/json');
    const init: StreamingInit = {
      method: target.jsonRoute.method,
      headers,
      body: oversizeStream(target.maxBodyBytes),
      duplex: 'half',
    };
    await expectEnvelope(await target.fetch(target.jsonRoute.path, init), 413, 'PAYLOAD_TOO_LARGE');
  },
  'malformed-json': async (target) => {
    await expectEnvelope(
      await sendToJsonRoute(target, '{"conformance":', 'application/json'),
      400,
      'BAD_REQUEST',
    );
  },
  'unknown-path': async (target) => {
    await expectEnvelope(
      await target.fetch(target.unknownPath, { headers: target.getRoute.headers }),
      404,
      'NOT_FOUND',
    );
  },
  'request-id': async (target) => {
    const { echoesValidInbound } = declared(target.requestIdHeader, 'request id header');
    const probes = requestIdProbes(target);
    const valid: RequestIdObservation[] = [];
    const invalid: RequestIdObservation[] = [];
    for (const [index, probe] of probes.entries()) {
      valid.push(await observeRequestId(probe, `conf-req-${index}`));
      invalid.push(await observeRequestId(probe, INVALID_REQUEST_ID));
    }
    expect(valid).toEqual(
      probes.map((probe, index) => ({
        probe: probe.label,
        status: expect.toSatisfy(probe.status),
        requestId: echoesValidInbound
          ? `conf-req-${index}`
          : expect.stringMatching(VALID_REQUEST_ID),
      })),
    );
    expect(invalid).toEqual(
      probes.map((probe) => ({
        probe: probe.label,
        status: expect.toSatisfy(probe.status),
        requestId: expect.stringMatching(VALID_REQUEST_ID),
      })),
    );
  },
  unauthenticated: async (target) => {
    const route = declared(target.unauthenticated, 'unauthenticated route');
    const response = await target.fetch(route.path, { method: route.method });
    await expectEnvelope(response, 401, 'UNAUTHORIZED');
    if (route.expectChallenge) {
      expect(response.headers.get('www-authenticate')).toMatch(/\S/);
    }
  },
  'fault-masking': async (target) => {
    const fault = declared(target.fault, 'fault trigger');
    expect(fault.secrets.length).toBeGreaterThan(0);
    const response = await fault.trigger({});
    const text = await response.text();
    const body = parseBody(text);
    expect({ status: response.status, body }).toMatchObject({
      status: expect.toSatisfy((status: number) => status >= 500 && status < 600),
      body: {
        defined: expect.any(Boolean),
        code: expect.toSatisfy((code: unknown) => REGISTERED_ERROR_CODES.has(String(code))),
        message: expect.any(String),
      },
    });
    const surfaces = [text, ...[...response.headers].map(([name, value]) => `${name}: ${value}`)];
    expect(
      fault.secrets.filter((secret) => surfaces.some((surface) => surface.includes(secret))),
    ).toEqual([]);
    expect({
      cacheControl: response.headers.get('cache-control'),
      contentType: response.headers.get('content-type'),
    }).toEqual({
      cacheControl: expect.stringMatching(NO_STORE),
      contentType: expect.stringMatching(JSON_CONTENT_TYPE),
    });
  },
  'opaque-origin-bodyless-post': async (target) => {
    const route = declared(target.opaqueOriginPost, 'opaque-origin POST route');
    for (const origin of OPAQUE_ORIGINS) {
      const response = await target.fetch(route.path, {
        method: 'POST',
        headers: { ...route.headers, origin },
      });
      const allowOrigin = response.headers.get('access-control-allow-origin');
      const body = await expectEnvelope(response, 403, route.code ?? 'FORBIDDEN');
      expect({ origin, defined: body.defined, allowOrigin }).toEqual({
        origin,
        defined: route.listed,
        allowOrigin: null,
      });
    }
  },
  'foreign-project': async (target) => {
    const foreign = declared(target.foreignProject, 'foreign project');
    const procedures = listPublicApiProcedures(foreign.served).filter(({ route }) =>
      route.path.includes('{brainId}'),
    );
    expect(procedures.length).toBeGreaterThan(0);
    const answers = [];
    for (const { path, route } of procedures) {
      const url = route.path
        .replace('{brainId}', encodeURIComponent(foreign.projectId))
        .replaceAll(/\{[^}]+\}/g, 'conformance');
      const headers = new Headers(foreign.headers);
      const bodied = route.method !== 'GET' && route.method !== 'HEAD';
      if (bodied) headers.set('content-type', 'application/json');
      const response = await target.fetch(url, {
        method: route.method,
        headers,
        ...(bodied ? { body: '{}' } : {}),
      });
      const body = parseBody(await response.text());
      const field = (name: string) =>
        typeof body === 'object' && body !== null && name in body
          ? (body as Record<string, unknown>)[name]
          : undefined;
      answers.push({
        procedure: path.join('.'),
        status: response.status,
        code: field('code'),
        defined: field('defined'),
      });
    }
    expect(answers).toEqual(
      procedures.map(({ path }) => ({
        procedure: path.join('.'),
        status: 404,
        code: 'NOT_FOUND',
        defined: true,
      })),
    );
  },
};

const OPTIONAL_CAPABILITIES = [
  ['request-id', 'requestIdHeader'],
  ['unauthenticated', 'unauthenticated'],
  ['fault-masking', 'fault'],
  ['opaque-origin-bodyless-post', 'opaqueOriginPost'],
  ['foreign-project', 'foreignProject'],
] as const satisfies readonly (readonly [
  PublicApiConformanceVector,
  keyof PublicApiConformanceTarget,
])[];

function isConformanceVector(name: string): name is PublicApiConformanceVector {
  return (PUBLIC_API_CONFORMANCE_VECTORS as readonly string[]).includes(name);
}

function registrationProblems(target: PublicApiConformanceTarget): string[] {
  const problems = Object.entries(target.skip ?? {}).flatMap(([vector, reason]) => {
    if (!isConformanceVector(vector)) return [`skips unknown vector "${vector}"`];
    return reason?.trim() ? [] : [`skips "${vector}" without a reason`];
  });
  for (const [vector, capability] of OPTIONAL_CAPABILITIES) {
    if (target[capability] === undefined && target.skip?.[vector] === undefined) {
      problems.push(`declares neither ${capability} nor a reason to skip "${vector}"`);
    }
  }
  return problems;
}

export function runPublicApiConformanceVector(
  vector: PublicApiConformanceVector,
  target: PublicApiConformanceTarget,
): Promise<void> {
  return VECTORS[vector](target);
}

export function registerPublicApiConformance(target: PublicApiConformanceTarget): void {
  const problems = registrationProblems(target);
  if (problems.length > 0) {
    throw new Error(`public API conformance (${target.label}) ${problems.join('; ')}`);
  }
  const skipped = Object.entries(target.skip ?? {});
  if (skipped.length > 0) {
    console.warn(
      `public API conformance (${target.label}) skips ${skipped.length} vector(s): ${skipped
        .map(([vector, reason]) => `${vector} (${reason})`)
        .join('; ')}`,
    );
  }

  describe(`public API conformance: ${target.label}`, () => {
    for (const vector of PUBLIC_API_CONFORMANCE_VECTORS) {
      const reason = target.skip?.[vector];
      if (reason === undefined) {
        test(vector, () => runPublicApiConformanceVector(vector, target));
      } else {
        test.skip(`${vector} (skipped: ${reason})`);
      }
    }
  });
}
