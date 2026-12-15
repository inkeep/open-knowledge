import { expect, test } from 'vitest';
import type { ControlConnection } from './control.ts';
import { relayMethod, serveMethodRelay } from './relay.ts';

const connection = {} as ControlConnection;

test('a relayed call runs the named method and returns its value, even undefined', async () => {
  const target = {
    add: (a: number, b: number) => a + b,
    nothing: () => undefined,
  };
  const handler = serveMethodRelay(target, ['add', 'nothing']);
  const call = relayMethod(async (_kind, params) => handler(params, connection), 'calc');
  expect(await call('add', 2, 3)).toBe(5);
  expect(await call('nothing')).toBeNull();
});

test('a method outside the allowed list is refused, even when the target has it', async () => {
  const target = { secret: () => 'leaked', close: () => 'closed' };
  const handler = serveMethodRelay(target, ['close']);
  await expect(
    Promise.resolve(handler({ method: 'secret', args: [] }, connection)),
  ).rejects.toMatchObject({
    code: 'unsupported',
  });
  await expect(Promise.resolve(handler({ method: 'toString' }, connection))).rejects.toMatchObject({
    code: 'unsupported',
  });
});

test('JSON relay preserves omitted trailing arguments without trimming null or interior positions', async () => {
  const handler = serveMethodRelay({ args: (...args: unknown[]) => args }, ['args']);
  const call = relayMethod(
    async (_kind, params) => handler(JSON.parse(JSON.stringify(params)), connection),
    'args',
  );
  expect(await call('args', 'project', undefined, undefined)).toEqual(['project']);
  expect(await call('args', 'project', null, undefined)).toEqual(['project', null]);
  expect(await call('args', 'project', undefined, 'revision', undefined)).toEqual([
    'project',
    null,
    'revision',
  ]);
});
