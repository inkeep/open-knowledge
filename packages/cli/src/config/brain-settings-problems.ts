import { brainSettingsFile } from '@inkeep/openknowledge-core/server';
import {
  BRAIN_SETTINGS,
  type BrainSettingName,
  createSettingsReader,
  settingNestedForm,
  type UnreadableSettings,
} from '@inkeep/openknowledge-core/settings';

export interface BrainSettingsProblems {
  readonly file: string;
  readonly unusable: readonly BrainSettingName[];
  readonly misplaced: readonly BrainSettingName[];
  readonly unreadable?: UnreadableSettings;
}

export async function readBrainSettingsProblems(folder: string): Promise<BrainSettingsProblems> {
  const file = brainSettingsFile(folder);
  const answer = await createSettingsReader({ settings: BRAIN_SETTINGS, source: file }).read({
    canChange: false,
  });
  const withSource = (source: string) =>
    BRAIN_SETTINGS.filter((entry) => answer.settings[entry.name].source === source).map(
      (entry) => entry.name,
    );
  return {
    file: file.path,
    unusable: withSource('unusable'),
    misplaced: withSource('misplaced'),
    ...(answer.unreadable === undefined ? {} : { unreadable: answer.unreadable }),
  };
}

export function brainSettingsProblemLines(problems: BrainSettingsProblems): string[] {
  if (problems.unreadable !== undefined)
    return [`${problems.unreadable.message}, so every brain setting uses its default.`];
  return [
    ...problems.unusable.map(
      (name) => `${problems.file}: the value of ${name} can't be used, so its default is used.`,
    ),
    ...problems.misplaced.map(
      (name) =>
        `${problems.file}: ${name} is written as one key, so it is not read and its default is used. Write it nested instead: ${settingNestedForm(name)}`,
    ),
  ];
}
