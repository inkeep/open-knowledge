import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { timerRepairWarning } from './shared-worker-timer-warning.ts';
import { parseWorkflowCommands } from './workflow-commands.test-helper.ts';

const workspace = resolve('checkout');
const env = { GITHUB_WORKSPACE: workspace, GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '2' };

test('a repair is one warning with a decodable source and occurrence', () => {
  const previous = 'a%,:\r\n%0A.ts';
  const repair = {
    previous: join(workspace, previous),
    successor: join(workspace, 'tests', 'next.ts'),
    keys: ['setTimeout', 'clearInterval'],
  };
  const { annotation } = timerRepairWarning(repair, env);
  expect(annotation.split('\n')).toHaveLength(3);
  const [command] = parseWorkflowCommands(annotation);
  expect(command.command).toBe('warning');
  expect(command.properties).toEqual({ title: 'Shared worker timer repair', file: previous });
  expect(command.message).toMatch(/^OK_TIMER_REPAIR_V1 /);
  expect(JSON.parse(command.message.slice('OK_TIMER_REPAIR_V1 '.length))).toEqual({
    previous,
    successor: 'tests/next.ts',
    keys: repair.keys,
    runId: '17',
    runAttempt: '2',
    occurrence: expect.stringMatching(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
    ),
  });
});

test('an external source has a relative label and no checkout annotation path', () => {
  const previous = join(`${workspace}-export`, 'producer.ts');
  const [command] = parseWorkflowCommands(
    timerRepairWarning(
      { previous, successor: join(workspace, 'next.ts'), keys: ['setInterval'] },
      env,
    ).annotation,
  );
  expect(command.properties).toEqual({ title: 'Shared worker timer repair' });
  expect(JSON.parse(command.message.slice('OK_TIMER_REPAIR_V1 '.length)).previous).toBe(
    'producer.ts',
  );
});
