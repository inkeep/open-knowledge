import {
  parseStructuredConsoleMessage,
  prepareCapturedConsoleMessage,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
} from '@inkeep/openknowledge-core/logging/renderer-log';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { warnPublicApiFailure } from '../public-api-failure';
import {
  type DiagnosticDocumentId,
  type DocumentNames,
  describeConsoleCall,
  operationalFields,
} from './diagnostic-entry';

const names: DocumentNames = {
  id: (documentPath) => `id-${documentPath.length}` as DiagnosticDocumentId,
  redact: (text) => text.replaceAll('Quarterly Plan', '[doc]'),
};

test.each(['docName', 'documentPath'])('records only the document id for %s', (key) => {
  expect(operationalFields({ [key]: 'private.md' }, names)).toEqual({ doc: 'id-10' });
});

const THROW_SITE = '    at readWorkspaces (/home/reporter/app/assets/index.js:4:2)';

async function outage(message: string): Promise<Error> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://app.example.test',
    validation: 'full',
    fetch: async () =>
      Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message,
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        { status: 503 },
      ),
  });
  const error = await api.workspaces.list({}).then(
    () => expect.unreachable('the read should fail'),
    (failure: unknown) => failure,
  );
  if (!(error instanceof Error)) throw new Error('the read should fail with an Error');
  error.stack = `${error.name}: ${error.message}\n${THROW_SITE}`;
  return error;
}

function warnedArguments(warn: () => void): unknown[] {
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    warn();
    expect(spy).toHaveBeenCalledTimes(1);
    return spy.mock.calls[0] ?? [];
  } finally {
    spy.mockRestore();
  }
}

test('a failed public API read is warned as one line whose fields a console text capture can read', async () => {
  const error = await outage('Authorization is unavailable');
  const args = warnedArguments(() =>
    warnPublicApiFailure('project-access-unavailable', error, { read: 'project' }),
  );

  expect(args).toHaveLength(1);
  expect(parseStructuredConsoleMessage(prepareCapturedConsoleMessage(String(args[0])))).toEqual({
    event: 'project-access-unavailable',
    fields: {
      event: 'project-access-unavailable',
      read: 'project',
      kind: 'unavailable',
      source: 'api',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      problemType: 'urn:openknowledge:error:api-unavailable',
      reason: null,
      error: {
        name: 'ORPCError',
        message: 'Authorization is unavailable',
        stack:
          'ORPCError: Authorization is unavailable\n    at readWorkspaces (~/app/assets/index.js:4:2)',
      },
    },
  });
});

test('the on-device recording keeps which read failed, the redacted error message and its stack', async () => {
  const error = await outage('Quarterly Plan could not be authorized');
  const args = warnedArguments(() =>
    warnPublicApiFailure('project-access-unavailable', error, { read: 'project' }),
  );

  expect(describeConsoleCall('warn', args, 1, names)).toEqual({
    at: 1,
    kind: 'log',
    level: 'warn',
    message: 'project-access-unavailable ORPCError: [doc] could not be authorized',
    stack:
      'ORPCError: [doc] could not be authorized\n    at readWorkspaces (~/app/assets/index.js:4:2)',
    fields: {
      event: 'project-access-unavailable',
      read: 'project',
      kind: 'unavailable',
      source: 'api',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
      problemType: 'urn:openknowledge:error:api-unavailable',
      reason: null,
    },
  });
});

function warnedLine(error: Error): unknown {
  return warnedArguments(() =>
    warnPublicApiFailure('workspace-access-read-failed', error, { read: 'workspaces' }),
  )[0];
}

test('a credential in a long error message is scrubbed whole by the desktop and on-device captures', () => {
  const line = warnedLine(
    new TypeError(`${'a'.repeat(465)} https://reporter:hunter2secret@files.example.test/x`),
  );

  expect(prepareCapturedConsoleMessage(String(line))).not.toContain('reporter:hunt');
  expect(JSON.stringify(describeConsoleCall('warn', [line], 1, names))).not.toContain(
    'reporter:hunt',
  );
});

test('a document name in a long error message is redacted whole by the on-device recording', () => {
  const line = warnedLine(new TypeError(`${'a'.repeat(480)} Quarterly Plan was not found`));

  expect(JSON.stringify(describeConsoleCall('warn', [line], 1, names))).not.toContain('Quarter');
});

test('an error too long for the capture limit, counted after JSON escaping, drops whole parts rather than cutting them', () => {
  const escaped = new TypeError('Authorization is unavailable');
  escaped.stack = `TypeError: ${'\u0000'.repeat(4_000)}`;
  const huge = new TypeError('x'.repeat(20_000));
  huge.stack = `TypeError: x\n${'    at frame (https://app.example.test/assets/app.js:1:1)\n'.repeat(2_000)}`;
  const lines = [escaped, huge].map(
    (error) =>
      warnedArguments(() =>
        warnPublicApiFailure('workspace-access-read-failed', error, { read: 'workspaces' }),
      )[0],
  );

  for (const line of lines)
    expect(String(line).length).toBeLessThanOrEqual(RENDERER_LOG_MAX_MESSAGE_BYTES);
  const [withoutStack, withoutText] = lines.map(
    (line) => parseStructuredConsoleMessage(prepareCapturedConsoleMessage(String(line)))?.fields,
  );
  expect(withoutStack).toMatchObject({
    event: 'workspace-access-read-failed',
    read: 'workspaces',
    error: { name: 'TypeError', message: 'Authorization is unavailable', stackChars: 4_011 },
  });
  expect(withoutStack?.error).not.toHaveProperty('stack');
  expect(withoutText).toMatchObject({
    event: 'workspace-access-read-failed',
    error: { name: 'TypeError', messageChars: 20_000, stackChars: huge.stack.length },
  });
  expect(describeConsoleCall('warn', [lines[1]], 1, names)).toMatchObject({
    message: 'workspace-access-read-failed TypeError',
    fields: { event: 'workspace-access-read-failed', read: 'workspaces' },
  });
});
