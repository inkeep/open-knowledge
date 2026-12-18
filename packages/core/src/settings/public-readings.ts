import * as z from 'zod';
import { isPublicApiAnswerObject } from '../public-api/answer.ts';
import { can, whyNot } from '../public-api/capability-list.ts';
import { CapabilityDecisionSchema } from '../public-api/capability-list-schema.ts';
import type { SettingsList } from './entry.ts';
import type { AccountSettingsList, BrainSettingsList } from './list.ts';
import {
  readSettingsAnswer,
  SettingsFileProblemSchema,
  type SettingsReading,
  type UnreadableSettings,
} from './wire.ts';

const problem = z.object(SettingsFileProblemSchema.shape);
const row = z.object({
  value: z.unknown().nonoptional(),
  source: z.string(),
  capabilities: z.object({ change: CapabilityDecisionSchema }),
});

const fileProblem = problem.optional();
const brainRow = row.extend({ problem: fileProblem });
const readableRow = brainRow.refine(
  ({ source, capabilities, problem }) =>
    source !== 'unreadable' &&
    whyNot(capabilities, 'change').includes('settings_unreadable') === (problem !== undefined),
);
const fallbackRow = brainRow.refine(
  ({ source, capabilities, problem }) =>
    source === 'unreadable' &&
    problem === undefined &&
    whyNot(capabilities, 'change').includes('settings_unreadable'),
);

function readRows<L extends SettingsList>(
  list: L,
  entries: unknown,
  schema: typeof row | typeof brainRow,
  unreadable?: UnreadableSettings,
): SettingsReading<L> | undefined {
  if (!isPublicApiAnswerObject(entries)) return undefined;
  const settings: Record<string, unknown> = {};
  for (const { name } of list) {
    if (!Object.hasOwn(entries, name)) continue;
    const parsed = schema.safeParse(entries[name]);
    if (!parsed.success) return undefined;
    const { value, source, capabilities } = parsed.data;
    const groupProblem = 'problem' in parsed.data ? parsed.data.problem : undefined;
    settings[name] = {
      value,
      source: unreadable === undefined ? source : 'default',
      canChange: can(capabilities, 'change'),
      changeBlocked: groupProblem ?? null,
    };
  }
  return readSettingsAnswer(
    list,
    unreadable === undefined ? { settings } : { settings, unreadable },
  );
}

export function readBrainSettingsAnswer(
  list: BrainSettingsList,
  answer: unknown,
): SettingsReading<BrainSettingsList> | undefined {
  if (!isPublicApiAnswerObject(answer)) return undefined;
  const parsed = fileProblem.safeParse(answer.unreadable);
  if (!parsed.success) return undefined;
  return parsed.data === undefined
    ? readRows(list, answer.settings, readableRow)
    : readRows(list, answer.settings, fallbackRow, parsed.data);
}

export function readCloudAccountRows(
  list: AccountSettingsList,
  answer: unknown,
): SettingsReading<AccountSettingsList> | undefined {
  return isPublicApiAnswerObject(answer) ? readRows(list, answer.settings, row) : undefined;
}
