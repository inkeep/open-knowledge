import { currentSetUpCommand } from '@inkeep/openknowledge-core';
import { brainSettingsFilePath, inspectBrainSettingsPath } from '@inkeep/openknowledge-core/server';
import {
  brainSettingsProblemLines,
  readBrainSettingsProblems,
} from '../../config/brain-settings-problems.ts';
import { CONFIG_FILENAME, OPENKNOWLEDGE_DIR } from '../../constants.ts';
import type { CheckContext, CheckDefinition, CheckResult } from './types.ts';

export function makeConfigYamlCheck(): CheckDefinition {
  return {
    name: 'config-yaml',
    run: async (ctx: CheckContext): Promise<CheckResult> => {
      const configPath = brainSettingsFilePath(ctx.cwd);
      if (inspectBrainSettingsPath(configPath) === 'missing') {
        return {
          name: 'config-yaml',
          status: 'warn',
          summary: `${OPENKNOWLEDGE_DIR}/${CONFIG_FILENAME} not found (brain not initialized)`,
          remediation: `Run \`${currentSetUpCommand()}\` to scaffold the brain.`,
        };
      }
      const problems = brainSettingsProblemLines(await readBrainSettingsProblems(ctx.cwd));
      if (problems.length > 0)
        return { name: 'config-yaml', status: 'warn', summary: problems.join(' ') };
      return { name: 'config-yaml', status: 'pass', summary: 'parses' };
    },
  };
}
