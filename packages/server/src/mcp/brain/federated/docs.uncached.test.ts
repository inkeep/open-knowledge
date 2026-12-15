import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  classifyPublicApiError,
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import { type FederatedFailure, type FederatedHostFailure, federatedFailure } from './failure.ts';
import { apiCallFailed, RELAYED_ERROR_CODES } from './relay.ts';

const MCP_REFERENCE = readFileSync(
  fileURLToPath(new URL('../../../../../../docs/content/reference/mcp.mdx', import.meta.url)),
  'utf8',
);

type RegisteredCode =
  | (typeof PUBLIC_API_ERROR_CODES)[number]
  | (typeof PUBLIC_API_TRANSPORT_ERROR_CODES)[number];

const REGISTERED_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  SERVICE_UNAVAILABLE: 503,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  MISDIRECTED_REQUEST: 421,
  TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_SERVER_ERROR: 500,
  GATEWAY_TIMEOUT: 504,
} as const satisfies Record<RegisteredCode, number>;

const SECTION_START = MCP_REFERENCE.indexOf('## Cloud API tools');
const SECTION_END = MCP_REFERENCE.indexOf('\n## ', SECTION_START + 1);
const SECTION = MCP_REFERENCE.slice(SECTION_START, SECTION_END === -1 ? undefined : SECTION_END);

const CAUSES: Readonly<Record<string, FederatedFailure>> = {
  'api-unavailable': { host: 'unavailable' },
  'rate-limited': { host: 'rate-limited' },
  'api-unreachable': {
    api: { source: 'transport', kind: 'network', code: undefined, status: undefined },
  },
  'api-timeout': {
    api: { source: 'transport', kind: 'timeout', code: undefined, status: undefined },
  },
  'api-cancelled': {
    api: { source: 'transport', kind: 'aborted', code: undefined, status: undefined },
  },
  'api-unreadable': {
    api: { source: 'response', kind: 'malformed-response', code: undefined, status: undefined },
  },
  'api-blocked': {
    api: {
      source: 'gateway',
      kind: 'malformed-response',
      code: 'MALFORMED_ORPC_RESPONSE',
      status: 200,
    },
  },
  'api-overloaded': { host: 'overloaded' },
  internal: { host: 'failed' },
  'api-not-sent': {
    api: { source: 'client', kind: 'internal', code: undefined, status: undefined },
  },
  'connection-unauthorized': { host: 'refused' },
};

const ANSWERED_FAILURE: FederatedFailure = {
  api: {
    source: 'api',
    kind: 'internal',
    code: 'INTERNAL_SERVER_ERROR',
    status: 500,
    message: 'Internal server error',
  },
};

interface Row {
  readonly code: string;
  readonly answered: boolean;
  readonly read: boolean;
  readonly change: boolean;
}

const ROWS: readonly Row[] = SECTION.split('\n')
  .filter((line) => /^\| `[^`]+`/.test(line))
  .map((line) => {
    const cells = line.split('|').map((cell) => cell.trim());
    return {
      code: /`([^`]+)`/.exec(cells[1] ?? '')?.[1] ?? '',
      answered: (cells[1] ?? '').includes('`error.status`'),
      read: cells[2] === '`true`',
      change: cells[3] === '`true`',
    };
  });

function relayedCause(cause: FederatedFailure, read: boolean) {
  return (
    apiCallFailed(federatedFailure(cause), read).structuredContent as {
      error: { code: string; status?: number; message: string; retryable: boolean };
    }
  ).error;
}

function relayed(code: string, read: boolean) {
  const cause = CAUSES[code];
  if (cause === undefined) throw new Error(`no failure produces \`${code}\``);
  return relayedCause(cause, read);
}

function relayedRow(row: Row, read: boolean) {
  return row.answered ? relayedCause(ANSWERED_FAILURE, read) : relayed(row.code, read);
}

describe('the Cloud API tools section of the MCP reference', () => {
  test('lists every code the relay assigns, and nothing else', () => {
    expect(
      ROWS.filter((row) => !row.answered)
        .map((row) => row.code)
        .sort(),
    ).toEqual([...RELAYED_ERROR_CODES].sort());
    expect(ROWS.filter((row) => row.answered).map((row) => row.code)).toEqual([
      relayedCause(ANSWERED_FAILURE, true).code,
    ]);
    for (const row of ROWS) expect(CAUSES, row.code).toHaveProperty(row.code);
  });

  test('keeps the advice of every cause that is not retryable even on a read, beside the read-first sentence', () => {
    const advised = ROWS.filter(
      (row) => !row.read && relayedRow(row, false).message.includes('read the current state'),
    );
    expect(advised.map((row) => row.code).sort()).toEqual(
      ['api-blocked', 'internal', 'api-unreadable'].sort(),
    );
    for (const { code } of advised)
      expect(relayed(code, false).message, code).toBe(
        `${relayed(code, true).message} The change may already have been applied, so read the current state first.`,
      );
    expect(relayed('api-blocked', false).message).toContain('Tell the user rather than retrying.');
    expect(relayed('api-unreadable', false).message).toContain(
      'Tell the user rather than retrying.',
    );
  });

  test('puts the read first on an overloaded change, and the wait of the row before that read', () => {
    const row = ROWS.find(({ code }) => code === 'api-overloaded');
    expect(row).toMatchObject({ read: true, change: false });
    expect(relayed('api-overloaded', true).message).toBe(
      'OpenKnowledge Cloud is overloaded. Wait at least 10 seconds, then try again. If it is still overloaded, wait twice as long before each further try, and tell the user if it lasts more than a minute.',
    );
    expect(relayed('api-overloaded', false).message).toBe(
      'OpenKnowledge Cloud is overloaded. The change may already have been applied, so read the current state before trying again. Wait at least 10 seconds before that read. If it is still overloaded, wait twice as long before each further try, and tell the user if it lasts more than a minute.',
    );
  });

  test.each([
    ['failed', 'api-not-sent', false],
    ['overloaded', 'api-overloaded', true],
    ['unreadable', 'api-not-sent', false],
    ['unavailable', 'api-unavailable', true],
    ['rate-limited', 'rate-limited', true],
    ['refused', 'connection-unauthorized', false],
  ] as const)(
    'relays a host %s before the API call was sent by a code that says nothing was applied',
    (host: FederatedHostFailure, code, retryable) => {
      for (const read of [true, false]) {
        const error = (
          apiCallFailed(federatedFailure({ host, unsent: true }), read).structuredContent as {
            error: { code: string; message: string; retryable: boolean };
          }
        ).error;
        expect(error).toMatchObject({ code, retryable });
        expect(error.message).toMatch(/^The API call was not sent, so nothing was applied\. /);
        expect(error.message).not.toContain('read the current state');
      }
    },
  );

  test.each(ROWS)('states the retryable values the relay gives `$code`', (row) => {
    const { code, read, change, answered } = row;
    expect(relayedRow(row, true)).toMatchObject({ code, retryable: read });
    expect(relayedRow(row, false)).toMatchObject({ code, retryable: change });
    expect(relayedRow(row, true).status !== undefined).toBe(answered);
  });

  test('names by code alone every change that may have applied and every one that did not', () => {
    const codes = (text: string | undefined) =>
      [...(text ?? '').matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort();
    const sentence = /So after (.+?), the message says to read the current state first\./.exec(
      SECTION,
    )?.[1];
    const exempt = /can mean the change was already applied, except (.+?)\. So after/.exec(
      SECTION,
    )?.[1];
    const notRetried = ROWS.filter((row) => !row.change);
    const readFirst = notRetried.filter((row) =>
      relayedRow(row, false).message.includes('read the current state'),
    );
    expect(sentence).toContain('the last row');
    expect(codes(sentence)).toEqual([...new Set(readFirst.map((row) => row.code))].sort());
    expect(codes(exempt)).toEqual(
      notRetried
        .filter((row) => !readFirst.includes(row))
        .map((row) => row.code)
        .sort(),
    );
    expect(codes(exempt)).toEqual(['api-not-sent', 'connection-unauthorized']);
    expect(relayedCause(ANSWERED_FAILURE, false).message).toContain('read the current state');
  });

  test('tells the failure inside the host apart from one before sending by code', () => {
    expect(relayed('internal', false)).toMatchObject({ code: 'internal', retryable: false });
    expect(relayed('internal', false).message).toContain('read the current state');
    expect(relayed('api-not-sent', false)).toMatchObject({
      code: 'api-not-sent',
      retryable: false,
    });
    expect(relayed('api-not-sent', false).message).not.toContain('read the current state');
  });

  test('quotes for `api-unavailable` only the statuses the API itself answers with that outcome', () => {
    const row = SECTION.split('\n').find((line) => line.startsWith('| `api-unavailable` |'));
    const quoted = [...(row ?? '').matchAll(/`(\d{3})`/g)].map((match) => Number(match[1]));
    const answered = [...PUBLIC_API_ERROR_CODES, ...PUBLIC_API_TRANSPORT_ERROR_CODES]
      .map((code) => ({ code, status: REGISTERED_STATUS[code] }))
      .filter(
        ({ code, status }) =>
          apiCallFailed(
            federatedFailure({
              api: {
                source: 'api',
                kind: classifyPublicApiError(new ORPCError(code, { status })).kind as never,
                code,
                status,
              },
            }),
            true,
          ).structuredContent?.error?.code === 'api-unavailable',
      )
      .map(({ status }) => status);
    expect(quoted.sort()).toEqual(answered.sort());
  });
});
