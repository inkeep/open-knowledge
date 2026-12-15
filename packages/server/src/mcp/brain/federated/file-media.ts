import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import { runFederatedApiOperation } from '../generated/binding/cloud-api.ts';
import {
  REFERENCE_NEEDS_DOCUMENT_ID,
  runToolApiCall,
  type ToolApiStep,
  uploadReadAnswer,
  uploadReadCall,
} from '../generated/extras/read-asset.ts';
import { requiredGeneratedTool } from '../generated/tools/assemble.ts';
import { operationFields } from '../generated/tools/operations.ts';
import { toolError } from './forward.ts';
import type { FederatedBrains } from './types.ts';

const readAsset = requiredGeneratedTool('read_asset');
const [byPath] = readAsset.ops;

export async function runFileMedia(
  args: Record<string, unknown>,
  brains: FederatedBrains,
  signal: AbortSignal,
) {
  if (args.reference !== undefined && args.documentId === undefined)
    return toolError(
      'invalid-arguments',
      `${REFERENCE_NEEDS_DOCUMENT_ID} Supply the id that shared_with_me lookup returns for the document's full path, or the \`id\` that shared_with_me list_my_shared gives for a document shared with you.`,
      false,
    );
  if (typeof args.brain !== 'string' || !isSafePathSegment(args.brain))
    return toolError(
      'invalid-arguments',
      'With documentId, pass the Cloud brain ID that shared_with_me list_my_shared returns as brainId.',
      false,
    );
  const call = uploadReadCall(byPath, operationFields(readAsset, args));
  if (call.refused !== undefined) return call.refused;
  const run = ({ op, fields }: ToolApiStep) =>
    runFederatedApiOperation(
      { name: readAsset.name, flat: true, ops: [{ ...op, projectScope: 'id' }] },
      { ...fields, brain: args.brain },
      brains,
      signal,
    );
  return uploadReadAnswer(await runToolApiCall(call, run), args, 'guest');
}
