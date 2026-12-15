import { localEndpointContract } from '@inkeep/openknowledge-core/local-api';
import {
  listPublicApiProcedures,
  type PublicApiProcedure,
} from '@inkeep/openknowledge-core/public-api';
import type {
  DeviceSettingsList,
  SettingsAnswer,
  SettingsChangeOutcome,
} from '@inkeep/openknowledge-core/settings';
import { z } from 'zod';
import { getLogger } from '../../runtime-logger.ts';
import type { FederatedDeviceSettings } from './federated/types.ts';
import type { RunHandWrittenOp } from './generated/extras/types.ts';
import { assembleApiTool } from './generated/tools/assemble.ts';
import { apiOperationsOf, chosenOpKind, operationFields } from './generated/tools/operations.ts';
import { toolRow } from './generated/tools/registry.ts';
import { advertisedInputJsonSchema, advertisedOutputJsonSchema } from './shared/open-output.ts';
import { failureMessage, toolResult } from './shared/tool-result.ts';

export interface DeviceSettingsService {
  read(): Promise<SettingsAnswer<DeviceSettingsList>>;
  change(input: unknown): Promise<SettingsChangeOutcome<DeviceSettingsList>>;
}

const GET_OP = 'get_device';
const UPDATE_OP = 'update_device';
const DESCRIPTION =
  ' `get_device` reads settings kept on this computer. `update_device` changes them. Both take no brain. If an update answer is lost, the change may already be stored, so sending it again can overwrite a newer choice.';

const log = getLogger('mcp:device-settings');
const localOperations = listPublicApiProcedures(localEndpointContract);

function localOperation(operationId: string): PublicApiProcedure {
  const operation = localOperations.find(({ route }) => route.operationId === operationId);
  if (operation === undefined)
    throw new Error(`The local contract has no ${operationId} operation.`);
  return operation;
}

function changeFields({ input, route }: PublicApiProcedure): z.ZodRawShape {
  if (input === undefined) throw new Error(`${route.operationId} declares no input.`);
  return input.shape;
}

function settingsAnswer({ output, route }: PublicApiProcedure): z.ZodObject {
  if (!(output instanceof z.ZodObject))
    throw new Error(`${route.operationId} needs an object output.`);
  return output;
}

async function answerDeviceSettings(
  service: DeviceSettingsService | undefined,
  args: Record<string, unknown>,
) {
  if (service === undefined)
    return toolResult({
      error: {
        code: 'gateway-unavailable',
        message:
          'The settings kept on this computer could not be read or changed because the background process is not running.',
        retryable: true,
      },
    });
  try {
    if (chosenOpKind(args) === GET_OP) return toolResult({ ...(await service.read()) });
    const outcome = await service.change(operationFields({ name: 'settings', ops: [] }, args));
    switch (outcome.kind) {
      case 'stored':
      case 'unchanged':
        return toolResult({ ...outcome.answer });
      case 'invalid':
        return toolResult({
          error: {
            code: 'invalid-request',
            message: 'Input validation failed',
            retryable: false,
            data: { issues: outcome.issues },
          },
        });
      case 'unreadable':
        return toolResult({
          error: {
            code: 'settings-unreadable',
            message: outcome.unreadable.message,
            retryable: false,
            data: { reason: 'settings_unreadable' },
          },
        });
    }
  } catch (error) {
    log.warn(
      {
        event: 'mcp.device-settings-failed',
        operation: chosenOpKind(args),
        cause: failureMessage(error),
      },
      '[mcp] settings kept on this device could not be read or changed',
    );
    return toolResult({
      error: {
        code: 'internal',
        message: 'Settings kept on this device could not be read or changed.',
        retryable: false,
      },
    });
  }
}

export function deviceSettingsEarlierAnswer(
  args: Record<string, unknown>,
): ((answer: unknown) => unknown) | undefined {
  const kind = chosenOpKind(args);
  if (kind === GET_OP) return localOperation('local_device_settings_get').meta.earlierAnswer;
  if (kind === UPDATE_OP) return localOperation('local_device_settings_update').meta.earlierAnswer;
  return undefined;
}

export function deviceSettingsTool(service?: DeviceSettingsService): FederatedDeviceSettings {
  const row = toolRow('settings');
  if (row === undefined) throw new Error('The settings tool has no row in the tool table.');
  const getOperation = localOperation('local_device_settings_get');
  const updateOperation = localOperation('local_device_settings_update');
  const answer = (args: Record<string, unknown>) => answerDeviceSettings(service, args);
  const extras: readonly RunHandWrittenOp[] = [
    {
      op: GET_OP,
      branch: z
        .strictObject({ kind: z.literal(GET_OP) })
        .describe('Read settings kept on this computer. It takes no brain.'),
      output: settingsAnswer(getOperation),
      effect: getOperation.meta.effect,
      bind: () => answer,
    },
    {
      op: UPDATE_OP,
      branch: z
        .strictObject({ kind: z.literal(UPDATE_OP), ...changeFields(updateOperation) })
        .describe(
          'Change or reset settings kept on this computer. It takes no brain and returns the settings after the change.',
        ),
      output: settingsAnswer(updateOperation),
      effect: updateOperation.meta.effect,
      bind: () => answer,
    },
  ];
  const tool = assembleApiTool(
    { ...row, description: `${row.description}${DESCRIPTION}`, extras },
    apiOperationsOf('settings'),
  );
  return {
    definition: { name: 'settings', config: tool.config, operations: tool.operations },
    inputJsonSchema: advertisedInputJsonSchema(tool.config.inputSchema),
    outputJsonSchema: advertisedOutputJsonSchema(tool.config.outputSchema),
    handles: (args) => {
      const kind = chosenOpKind(args);
      return kind === GET_OP || kind === UPDATE_OP;
    },
    answer,
  };
}
