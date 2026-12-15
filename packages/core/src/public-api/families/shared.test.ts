import { expect, test } from 'vitest';
import {
  OPERATION_REFUSAL_PROBLEM_TYPES,
  OPERATION_REFUSAL_REASONS_BY_SLUG,
  operationRefusalProblemType,
} from './shared.ts';

test('every refusal reason round-trips through its problem slug', () => {
  for (const [reason, slug] of Object.entries(OPERATION_REFUSAL_PROBLEM_TYPES)) {
    expect(OPERATION_REFUSAL_REASONS_BY_SLUG[slug], reason).toBe(reason);
  }
});

test('a refusal reason maps to its problem type, and anything else to none', () => {
  expect(operationRefusalProblemType('conflict')).toBe(
    'urn:openknowledge:error:concurrent-overwrite-refused',
  );
  expect(operationRefusalProblemType('invalid_frontmatter')).toBe(
    'urn:openknowledge:error:frontmatter-malformed',
  );
  expect(operationRefusalProblemType('toString')).toBeUndefined();
  expect(operationRefusalProblemType(404)).toBeUndefined();
});
