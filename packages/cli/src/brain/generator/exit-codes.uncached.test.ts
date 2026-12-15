import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createPublicApiClient,
  ERROR_STATUSES,
  isCauseCode,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { MIGRATE_NOTION_EXIT } from '../../commands/migrate.ts';
import { EXIT, exitForUploadProblem, PUBLIC_API_EXIT_CODES } from './exit-codes.ts';
import { operationFailure } from './failure.ts';

const DOCS_REFERENCE = fileURLToPath(
  new URL('../../../../../docs/content/reference/cloud-cli.mdx', import.meta.url),
);

function documentedRows(): Map<number, string> {
  const rows = readFileSync(DOCS_REFERENCE, 'utf8').matchAll(/^\| (\d+) \| (.+) \|$/gm);
  return new Map([...rows].map(([, code, meaning]) => [Number(code), meaning ?? '']));
}

test('the docs site CLI reference documents every exit code the CLI returns, and no other', () => {
  expect([...documentedRows().keys()].sort((a, b) => a - b)).toEqual(
    [...new Set([...Object.values(EXIT), ...Object.values(MIGRATE_NOTION_EXIT)])].sort(
      (a, b) => a - b,
    ),
  );
});

const REMEDIES = [
  ['forbidden', 'brain role does not allow'],
  ['precondition-failed', 'changed since you read it'],
  ['not-found', 'missing document'],
  ['unauthorized', 'sign-in'],
  ['unavailable', 'Retry later'],
  ['internal', 'unexpected Cloud error'],
] as const;

test.each(REMEDIES)('a %s answer exits on the docs row that names its remedy', (kind, remedy) => {
  expect(documentedRows().get(PUBLIC_API_EXIT_CODES[kind])).toContain(remedy);
});

async function failedCall(fetchImpl: typeof fetch): Promise<unknown> {
  const entry = listPublicApiProcedures(publicApiContract).find(
    (procedure) => procedure.route.operationId === 'invitations_get',
  );
  if (entry === undefined) throw new Error('no operation invitations_get');
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.test',
    token: async () => 'token',
    validation: 'except-outputs',
    fetch: fetchImpl,
  });
  const call = entry.path.reduce<object>(
    (node, key) => (node as Record<string, object>)[key] as object,
    client,
  ) as (input: unknown) => Promise<unknown>;
  try {
    await call({ invitationId: 'i1' });
  } catch (error) {
    return error;
  }
  throw new Error('the call did not fail');
}

const NAMED_EXAMPLE_DATA: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  PLAN_LIMIT: { limit: 'brainCount', maximum: 3 },
};

async function printedOperationCodes(): Promise<Set<string>> {
  const missing = ['document', 'brain', 'asset', 'version', 'folder', 'workspace', 'member'];
  const answers = [
    ...Object.entries(ERROR_STATUSES).map(([code, status]) => ({
      code,
      status,
      ...(NAMED_EXAMPLE_DATA[code] === undefined ? {} : { data: NAMED_EXAMPLE_DATA[code] }),
    })),
    ...missing.map((resource) => ({
      code: 'NOT_FOUND',
      status: ERROR_STATUSES.NOT_FOUND,
      data: { resource },
    })),
  ].map(
    ({ status, ...body }) =>
      (async () =>
        Response.json(
          { defined: true, message: body.code, ...body },
          { status, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
  );
  const thrown = [new DOMException('slow', 'TimeoutError'), new TypeError('fetch failed')].map(
    (error) =>
      (async () => {
        throw error;
      }) as unknown as typeof fetch,
  );
  const codes = new Set<string>();
  for (const fetchImpl of [...answers, ...thrown]) {
    const error = await failedCall(fetchImpl);
    for (const effect of ['read', 'update'] as const)
      codes.add(operationFailure(error, { effect }).code);
  }
  return codes;
}

test('the docs site CLI reference names only error codes a Cloud API failure prints', async () => {
  const statement =
    /For a Cloud API tool command, such as `members`, a failure the Cloud API returns[\s\S]*?`rate-limited`/.exec(
      readFileSync(DOCS_REFERENCE, 'utf8'),
    )?.[0];
  expect(statement).toBeDefined();
  const named = [...(statement ?? '').matchAll(/`([A-Za-z]+(?:[-_][A-Za-z]+)+)`/g)].map(
    ([, code]) => code,
  );
  expect(named.length).toBeGreaterThan(0);
  const printed = await printedOperationCodes();
  const printedAs = (cause: string) => cause.toLowerCase().replaceAll('_', '-');
  const pairedWithItsPrintedName = (code: string) =>
    isCauseCode(code) && named.includes(printedAs(code)) && printed.has(printedAs(code));
  expect(
    named.filter(
      (code) => code === undefined || (!printed.has(code) && !pairedWithItsPrintedName(code)),
    ),
  ).toEqual([]);
});

test.each([
  [EXIT.refused, 'split Markdown into linked pages'],
  [EXIT.service, 'local-connection-blocked'],
  [EXIT.service, 'nothing ran'],
  [EXIT.service, 'never opened'],
  [EXIT.usage, 'openknowledge-cloud status'],
])('exit %s carries its remedy on the docs page', (exit, remedy) => {
  expect(documentedRows().get(exit)).toContain(remedy);
});

test('an upload refused because the brain did not finish opening exits on the row the docs give brain-open-failed', () => {
  const exit = exitForUploadProblem('urn:openknowledge:error:brain-open-failed');
  expect(exit).toBe(EXIT.refused);
  expect(documentedRows().get(exit)).toContain('brain-open-failed');
});
