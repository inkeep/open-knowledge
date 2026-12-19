import * as z from 'zod';
import { isPublicApiAnswerObject } from '../public-api/answer.ts';
import { CapabilityDecisionSchema } from '../public-api/capability-list-schema.ts';
import {
  CloudUnreachableSchema,
  refineFileBackedAnswer,
  refineMarkedCopy,
} from './answer-schema.ts';
import type { SettingName, SettingsList } from './entry.ts';
import type { AccountSettingsList, BrainSettingsList } from './list.ts';
import {
  answerSchema,
  type SettingReading,
  SettingsFileProblemSchema,
  type SettingsReading,
  type UnrecognizedSettingReading,
} from './wire.ts';

const problem = z.object(SettingsFileProblemSchema.shape);
const row = z.object({
  value: z.unknown().nonoptional(),
  source: z.string(),
  capabilities: z.object({ change: CapabilityDecisionSchema }),
});

const fileAnswer = z
  .object({
    settings: z.record(z.string(), row.extend({ problem: problem.optional() })),
    unreadable: problem.optional(),
  })
  .superRefine(refineFileBackedAnswer);

const localMyAnswer = fileAnswer
  .safeExtend({
    cloudUnreachable: z.object(CloudUnreachableSchema.shape).optional(),
  })
  .superRefine(refineMarkedCopy);

const accountAnswer = z.object({ settings: z.record(z.string(), row) });

const answerShapes = {
  file: fileAnswer,
  'local-my': localMyAnswer,
  'cloud-account': accountAnswer,
} as const;

export type SettingsAnswerShape = keyof typeof answerShapes;

export function settingsIssueFields(issues: readonly z.core.$ZodIssue[]): readonly string[] {
  const fields = issues.map((issue) => {
    const path = issue.path.map((key) => (typeof key === 'number' ? '*' : String(key)));
    return `${path.join('.')}:${issue.code}`;
  });
  return [...new Set(fields)];
}

export function settingsAnswerIssues(
  shape: SettingsAnswerShape,
  list: SettingsList,
  answer: unknown,
): readonly string[] {
  const parsed = answerShapes[shape].safeParse(knownAnswer(list, answer));
  return parsed.success ? [] : settingsIssueFields(parsed.error.issues);
}

function knownAnswer(list: SettingsList, answer: unknown) {
  if (!isPublicApiAnswerObject(answer)) return undefined;
  const entries = answer.settings;
  if (!isPublicApiAnswerObject(entries)) return answer;
  const settings: Record<string, unknown> = {};
  for (const { name } of list) {
    if (Object.hasOwn(entries, name)) settings[name] = entries[name];
  }
  return { ...answer, settings };
}

function readValues<L extends SettingsList>(
  list: L,
  entries: Readonly<Record<string, SettingReading<unknown>>>,
): Pick<SettingsReading<L>, 'settings' | 'unrecognized'> {
  const settings: Record<string, SettingReading<unknown>> = {};
  const unrecognized: Partial<Record<SettingName<L>, UnrecognizedSettingReading>> = {};
  for (const entry of list) {
    const name: SettingName<L> = entry.name;
    const served = entries[name];
    if (served === undefined) continue;
    const value = entry.schema.safeParse(served.value);
    if (value.success) {
      settings[entry.name] = { ...served, value: value.data };
    } else if (entry.answer && typeof served.value === 'string') {
      const open = answerSchema(entry).safeParse(served.value);
      if (open.success && typeof open.data === 'string')
        unrecognized[name] = { ...served, value: open.data };
    }
  }
  return {
    settings: settings as SettingsReading<L>['settings'],
    ...(Object.keys(unrecognized).length > 0 ? { unrecognized } : {}),
  };
}

export function readSettingsAnswer<L extends SettingsList>(
  list: L,
  answer: unknown,
): SettingsReading<L> | undefined {
  const parsed = fileAnswer.safeParse(knownAnswer(list, answer));
  if (!parsed.success) return undefined;
  const { settings, ...rest } = parsed.data;
  return { ...rest, ...readValues(list, settings) };
}

export const readBrainSettingsAnswer = readSettingsAnswer<BrainSettingsList>;

export function readLocalMySettingsAnswer(list: AccountSettingsList, answer: unknown) {
  const parsed = localMyAnswer.safeParse(knownAnswer(list, answer));
  if (!parsed.success) return undefined;
  const { settings, ...rest } = parsed.data;
  return { ...rest, ...readValues(list, settings) };
}

export function readCloudAccountRows(
  list: AccountSettingsList,
  answer: unknown,
): SettingsReading<AccountSettingsList> | undefined {
  const parsed = accountAnswer.safeParse(knownAnswer(list, answer));
  return parsed.success ? readValues(list, parsed.data.settings) : undefined;
}
