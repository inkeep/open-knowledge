import { ZodToJsonSchemaConverter } from '@orpc/zod';
import { expect, test } from 'vitest';
import * as z from 'zod';
import { closedResponseEnum, responseEnum } from './response-enum.ts';

const Capacity = z.object({ state: responseEnum(['ok', 'near_full', 'full']) });

test('a response carrying a value the client does not know still parses', () => {
  expect(Capacity.parse({ state: 'overPlan' })).toEqual({ state: 'overPlan' });
});

test('a known value parses unchanged', () => {
  expect(Capacity.parse({ state: 'full' })).toEqual({ state: 'full' });
});

test('a value that is not a string is refused', () => {
  expect(Capacity.safeParse({ state: 3 }).success).toBe(false);
});

test('the published schema lists the known values as open, after the description', () => {
  const [schema] = new ZodToJsonSchemaConverter().convert(
    responseEnum(['ok', 'near_full', 'full'], { description: 'How full the brain is.' }),
    'output',
  );
  expect(JSON.stringify(schema)).toBe(
    '{"type":"string","description":"How full the brain is.","x-extensible-enum":["ok","near_full","full"],"examples":["ok","near_full","full"]}',
  );
});

test('a schema without a description carries only the open value list', () => {
  const [schema] = new ZodToJsonSchemaConverter().convert(
    responseEnum(['person', 'agent']),
    'output',
  );
  expect(JSON.stringify(schema)).toBe(
    '{"type":"string","x-extensible-enum":["person","agent"],"examples":["person","agent"]}',
  );
});

const Visibility = z.enum(['shared', 'private']).meta({ description: 'Who sees the thread.' });

test('a closed response refuses a value outside its list', () => {
  const Thread = z.object({ visibility: closedResponseEnum(['shared', 'private']) });
  expect(Thread.safeParse({ visibility: 'team' }).success).toBe(false);
  expect(Thread.parse({ visibility: 'private' })).toEqual({ visibility: 'private' });
});

test('the published schema marks a closed value list after its description', () => {
  const [schema] = new ZodToJsonSchemaConverter().convert(
    closedResponseEnum(['ok', 'nearFull', 'full'], { description: 'How full the brain is.' }),
    'output',
  );
  expect(JSON.stringify(schema)).toBe(
    '{"type":"string","enum":["ok","nearFull","full"],"description":"How full the brain is.","x-openknowledge-closed-enum":true}',
  );
});

test('marking a shared declaration closed keeps its description and leaves the declaration unmarked', () => {
  const converter = new ZodToJsonSchemaConverter();
  const [marked] = converter.convert(closedResponseEnum(Visibility), 'output');
  const [shared] = converter.convert(Visibility, 'output');
  expect(JSON.stringify(marked)).toBe(
    '{"type":"string","enum":["shared","private"],"description":"Who sees the thread.","x-openknowledge-closed-enum":true}',
  );
  expect(JSON.stringify(shared)).toBe(
    '{"type":"string","enum":["shared","private"],"description":"Who sees the thread."}',
  );
});

test('a marked shared declaration still refuses a value outside its list', () => {
  expect(closedResponseEnum(Visibility).safeParse('team').success).toBe(false);
});
