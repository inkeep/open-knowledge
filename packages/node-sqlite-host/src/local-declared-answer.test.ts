import { expect, test } from 'vitest';
import { type ServedAnswer, undeclaredParts } from './local-declared-answer.test-helper.ts';

const OPERATION = 'brains_folderSync_capabilities_get';

const MISDIRECTED = { defined: true, code: 'BRAIN_MISMATCH', message: 'Brain mismatch.' };

function answered(
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): ServedAnswer {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

test.each<[string, ServedAnswer, string[]]>([
  ['a refusal the operation lists', answered(421, MISDIRECTED), []],
  [
    'a status the operation does not list',
    answered(418, MISDIRECTED),
    [`${OPERATION} does not list 418`],
  ],
  [
    'a code its status does not list',
    answered(421, { ...MISDIRECTED, code: 'CONFLICT' }),
    [`${OPERATION} 421 does not list CONFLICT`],
  ],
  [
    'a listed code answered with defined: false',
    answered(421, { ...MISDIRECTED, defined: false }),
    [`${OPERATION} 421 answered defined false`],
  ],
  [
    'a body no listed branch admits',
    answered(421, { defined: true, code: 'BRAIN_MISMATCH' }),
    [
      `${OPERATION} 421 lists BRAIN_MISMATCH, but no branch admits {"defined":true,"code":"BRAIN_MISMATCH"}`,
    ],
  ],
  [
    'a header its status does not declare',
    answered(421, MISDIRECTED, { 'retry-after': '2' }),
    [`${OPERATION} 421 sends Retry-After but does not declare it`],
  ],
  [
    'a body that is not JSON',
    { status: 503, headers: { 'content-type': 'text/plain' }, body: 'Brain is shutting down' },
    [`${OPERATION} 503 is text/plain, not the /v1 error body`],
  ],
])(
  'checking %s against the local API reference finds what it does not list',
  (_, served, undeclared) => {
    expect(undeclaredParts(OPERATION, served)).toEqual(undeclared);
  },
);
