import { describe, expect, test } from 'vitest';
import { dbErrorFields, redactDbError } from './error-fields.ts';

const SECRET = '# quarterly-numbers\n\nrevenue was 4,318,220 in the fourth quarter\n';
const QUERY = 'insert into "doc_md_heads" ... on conflict ...';

function drizzleWrapper(cause?: unknown): Error {
  const err = new Error(`Failed query: ${QUERY}\nparams: ${SECRET}`);
  err.name = 'DrizzleQueryError';
  Object.assign(err, { query: QUERY, params: [SECRET], cause });
  return err;
}

function driverError(): Error {
  const err = new Error('permission denied for table doc_md_heads');
  err.name = 'error';
  Object.assign(err, { code: '42501', detail: `Failing row contains (${SECRET})` });
  return err;
}

describe('dbErrorFields', () => {
  test('unwraps one level to the driver error and keeps its SQLSTATE', () => {
    const fields = dbErrorFields(drizzleWrapper(driverError()));

    expect(fields.code).toBe('42501');
    expect(fields.message).toBe('permission denied for table doc_md_heads');
    expect(JSON.stringify(fields)).not.toContain('quarterly-numbers');
  });

  test('withholds the message of a wrapper that has no cause to unwrap to', () => {
    const fields = dbErrorFields(drizzleWrapper(undefined));

    expect(fields.message).not.toContain('quarterly-numbers');
    expect(fields.message).not.toContain('params:');
  });

  test('withholds rather than falls through when the unwrap bound is reached', () => {
    const cyclic = drizzleWrapper(undefined);
    Object.assign(cyclic, { cause: cyclic });

    const fields = dbErrorFields(cyclic);

    expect(fields.message).not.toContain('quarterly-numbers');
    expect(fields.message).not.toContain('4,318,220');
  });

  test('withholds when wrappers nest deeper than the unwrap bound', () => {
    let nested: Error = drizzleWrapper(driverError());
    for (let i = 0; i < 6; i += 1) nested = drizzleWrapper(nested);

    const fields = dbErrorFields(nested);

    expect(fields.message).not.toContain('quarterly-numbers');
  });

  test('drops the server-side fields that echo row values back', () => {
    const fields = dbErrorFields(driverError());

    expect(fields.code).toBe('42501');
    expect(JSON.stringify(fields)).not.toContain('Failing row contains');
    expect(JSON.stringify(fields)).not.toContain('quarterly-numbers');
  });

  test('reports a non-Error total rather than throwing', () => {
    expect(dbErrorFields('boom')).toEqual({ name: 'NonError', message: 'boom' });
    expect(dbErrorFields(undefined)).toEqual({ name: 'NonError', message: 'undefined' });
  });
});

describe('redactDbError', () => {
  test('carries the SQLSTATE and no cause chain a serializer could walk back down', () => {
    const redacted = redactDbError(drizzleWrapper(driverError()));

    expect(redacted.code).toBe('42501');
    expect(redacted.message).toBe('permission denied for table doc_md_heads');
    expect((redacted as { cause?: unknown }).cause).toBeUndefined();
    expect(redacted.stack ?? '').not.toContain('quarterly-numbers');
  });
});
