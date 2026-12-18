import { isErrorName } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { currentErrorCode, currentNamesAnswer } from './previous-names.ts';

test.each([
  'project-required',
  'ambiguous-project',
  'unknown-project',
  'project-unavailable',
  'projects-unavailable',
  'local-projects-unavailable',
  'cloud-project-required',
  'unsupported-project',
  'project-root-unknown',
  'project-overloaded',
  'project-busy',
  'project-open-failed',
  'project-changed',
  'project-error',
  'outside-project',
  'invalid-project',
  'project-access-denied',
  'project-authentication-required',
  'project-action-credential',
  'project-action-permission',
  'project-action-superseded',
  'project-action-stale',
  'project-storage-full',
])('%s from a server that predates the brain rename is no longer read as a brain code', (code) => {
  expect(currentErrorCode(code)).toBe(code);
  expect(isErrorName(code)).toBe(false);
});

test('brain-storage-full from a server that predates the merged name reads as storage-full', () => {
  expect(currentErrorCode('brain-storage-full')).toBe('storage-full');
});

test.each([
  ['aborted', 'api-canceled'],
  ['api-cancelled', 'api-canceled'],
  ['timeout', 'api-timeout'],
  ['api-rate-limited', 'rate-limited'],
  ['malformed-response', 'api-unreadable'],
  ['cloud-invalid-response', 'api-unreadable'],
  ['host-outdated', 'server-outdated'],
  ['unsupported', 'not-implemented'],
  ['unauthorized', 'connection-unauthorized'],
])('%s from a server that predates the merged name reads as %s', (retired, current) => {
  expect(currentErrorCode(retired)).toBe(current);
  expect(isErrorName(retired)).toBe(false);
  expect(isErrorName(current)).toBe(true);
});

test('api-failed from a server that predates the rename reads as internal', () => {
  expect(currentErrorCode('api-failed')).toBe('internal');
});

function answered(payload: Record<string, unknown>) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}

test('an answer without a retired error code keeps its read paths and fields as sent', () => {
  const sent = {
    filesRead: [{ path: '/project/img/logo.png' }],
    projectSkills: { skills: [] },
    warnings: [{ code: 'files_read_omitted', detail: 'Name the rest in another command.' }],
  };
  expect(currentNamesAnswer(answered(sent))).toEqual(answered(sent));
});

test('a refusal under a project code an older server sent is reported as a brain error that names the code', () => {
  const refusal = {
    error: { code: 'unknown-project', message: 'No reachable brain is named `wine`.' },
  };
  expect(currentNamesAnswer({ ...answered(refusal), isError: true })).toEqual({
    ...answered({
      error: {
        code: 'brain-error',
        message:
          "No reachable brain is named `wine`. The answer's code `unknown-project` is not one this version of OpenKnowledge knows.",
      },
    }),
    isError: true,
  });
});

test('a refusal under a current code is left as written', () => {
  const refusal = {
    error: { code: 'unknown-brain', message: 'No reachable brain is named `wine`.' },
  };
  const answer = { ...answered(refusal), isError: true };
  expect(currentNamesAnswer(answer)).toBe(answer);
});
