import { brainsList, brainsListOnThisComputer } from '../generated/extras/brains-list.ts';
import {
  assembleApiTool,
  type FederatedApiTool,
  requiredGeneratedTool,
} from '../generated/tools/assemble.ts';
import { apiOperationsOf } from '../generated/tools/operations.ts';
import { TOOL_TABLE } from '../generated/tools/registry.ts';

export const brainsTool = requiredGeneratedTool('brains');

const BRAINS_ROW: Extract<(typeof TOOL_TABLE)[number], { readonly name: 'brains' }> = TOOL_TABLE[0];

let localTool: FederatedApiTool | undefined;

export function localBrainsTool(): FederatedApiTool {
  localTool ??= assembleApiTool(
    {
      ...BRAINS_ROW,
      extras: [
        brainsListOnThisComputer,
        ...BRAINS_ROW.extras.filter((extra) => extra !== brainsList),
      ],
    },
    apiOperationsOf(BRAINS_ROW.name),
  );
  return localTool;
}
