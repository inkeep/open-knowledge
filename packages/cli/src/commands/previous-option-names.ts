import {
  managedArtifactScopeOf,
  SKILL_SCOPE_NAMES,
} from '@inkeep/openknowledge-core/constants/cc1';
import { type Command, InvalidArgumentError, Option } from 'commander';

const RETIRED_NAME_REFUSED = 'openknowledge.retired-name';
const RETIRED_SKILL_SCOPE = 'project';

export function retiredNameMessage(earlier: string, current: string, remedy: string): string {
  return `This version no longer accepts ${earlier}, the earlier name of ${current}. ${remedy}`;
}

export function retiredFlagMessage(flag: string, current: string): string {
  return retiredNameMessage(`--${flag}`, `--${current}`, `Pass --${current}.`);
}

export function addRetiredOption(command: Command, flag: string, current: string): Command {
  const option = new Option(`--${flag} [value]`).hideHelp();
  command.addOption(option);
  command.on(`option:${option.name()}`, () =>
    command.error(`error: ${retiredFlagMessage(flag, current)}`, { code: RETIRED_NAME_REFUSED }),
  );
  return command;
}

const SKILL_SCOPES: ReadonlyMap<string, string> = new Map(
  SKILL_SCOPE_NAMES.map((name) => [name, managedArtifactScopeOf(name)]),
);

export function skillScopeOption(description: string): Option {
  const option = new Option('--scope <scope>', description).argParser((value: string) => {
    const chosen = SKILL_SCOPES.get(value);
    if (chosen !== undefined) return chosen;
    if (value === RETIRED_SKILL_SCOPE)
      throw new InvalidArgumentError(
        retiredNameMessage('`project`', '`brain`', 'Pass --scope brain.'),
      );
    throw new InvalidArgumentError(`Allowed choices are ${SKILL_SCOPE_NAMES.join(', ')}.`);
  });
  option.argChoices = [...SKILL_SCOPE_NAMES];
  return option;
}
